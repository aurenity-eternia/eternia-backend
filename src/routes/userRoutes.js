const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const userCtrl = require("../controllers/userController");

const router = express.Router();

router.use(requireAuth, allowRoles("USER", "ADMIN"));

router.get("/dashboard", userCtrl.getUserDashboard);
router.patch("/profile", userCtrl.updateProfileDetails);
router.post("/sessions/:sessionId/cancel", userCtrl.cancelMySession);

// Wallet
router.post("/wallet/order", userCtrl.createWalletOrder);
router.post("/wallet/verify", userCtrl.verifyWalletPayment);
router.post("/payments/service/order", userCtrl.createServicePaymentOrder);
router.post("/payments/service/verify", userCtrl.verifyServicePayment);

// Expert Connect
router.get("/experts", userCtrl.getExperts);
router.get("/experts/:expertId/slots", userCtrl.getExpertAvailableSlots);
router.post("/experts/book", userCtrl.bookExpert);

// Peer Connect
router.post("/peer/chat", userCtrl.startPeerChat);
router.post("/peer/unlock", userCtrl.unlockPeerChat);
router.post("/sessions/peer", userCtrl.startPeerChat);
router.post("/sessions/peer/unlock", userCtrl.unlockPeerChat);
router.get("/sessions/:sessionId/messages", userCtrl.getPeerMessages);

// BlackBox
router.get("/blackbox/experts", userCtrl.getBlackboxExperts);
router.post("/blackbox/book", userCtrl.bookBlackboxSlot);
router.post("/blackbox/quote", userCtrl.getBlackboxQuoteForUser);
router.post("/blackbox/payment/order", userCtrl.createBlackboxPaymentOrder);
router.post("/blackbox/payment/verify", userCtrl.verifyBlackboxPayment);

// Sound Therapy
router.post("/sounds/:id/unlock", userCtrl.unlockSound);
router.post("/sounds/:id/play", userCtrl.recordSoundPlay);

// Self-Help
router.post("/quests/complete", userCtrl.completeQuest);
router.get("/journal", userCtrl.getJournalEntries);
router.post("/journal", userCtrl.createJournalEntry);

module.exports = router;
