const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const admin = require("../controllers/adminController");

const router = express.Router();

router.use(requireAuth, allowRoles("ADMIN"));

// Analytics
router.get("/overview", admin.getOverview);
router.get("/analytics", admin.getSiteAnalytics);

// People
router.get("/members", admin.getMembers);
router.patch("/members/:id/status", admin.toggleMemberStatus);
router.post("/staff", admin.createStaffMember);
router.post("/assign-role", admin.assignRole);
router.post("/grant-credits", admin.grantCredits);
router.get("/referral-codes", admin.getReferralCodes);
router.post("/referral-codes", admin.generateReferralCode);
router.get("/blackbox/settings", admin.getBlackboxSettings);
router.patch("/blackbox/settings", admin.updateBlackboxSettings);
router.get("/blackbox/referral-codes", admin.getBlackboxReferralCodes);
router.post("/blackbox/referral-codes", admin.generateBlackboxReferralCode);

// Activity
router.get("/sessions", admin.getSessions);
router.post("/sessions", admin.createSession);

// Institute
router.get("/institutions", admin.getInstitutions);
router.post("/institutions", admin.createInstitution);
router.patch("/institutions/:id/status", admin.toggleInstitutionStatus);
router.post("/institutions/:id/spoc-code", admin.generateSpocCodeForInstitution);
router.get("/inquiries", admin.getInquiries);
router.post("/inquiries", admin.createInquiry);
router.patch("/inquiries/:id/status", admin.updateInquiryStatus);

// Content
router.get("/training", admin.getTrainingModules);
router.post("/training", admin.createTrainingModule);
router.patch("/training/:id/toggle", admin.toggleTrainingModule);
router.delete("/training/:id", admin.deleteTrainingModule);

router.get("/sounds", admin.getSounds);
router.post("/sounds", admin.createSound);
router.delete("/sounds/:id", admin.deleteSound);

router.get("/quests", admin.getQuestCards);
router.post("/quests", admin.createQuestCard);
router.delete("/quests/:id", admin.deleteQuestCard);

// Safety
router.get("/escalations", admin.getEscalations);
router.patch("/escalations/:id/status", admin.updateEscalationStatus);
router.get("/audit-logs", admin.getAuditLogs);


router.get("/pricing", admin.getServicePricing);
router.patch("/pricing/:serviceKey", admin.updateServicePricing);
router.get("/refund-policy", admin.getAdminRefundPolicy);
router.patch("/refund-policy", admin.updateAdminRefundPolicy);
router.get("/refund-requests", admin.getRefundRequests);
router.patch("/refund-requests/:id", admin.reviewRefundRequest);

router.post("/institutes", admin.createInstitute);
router.post("/spocs", admin.createSpoc);



router.post("/grant-institute-credits", admin.grantInstituteCredits);

module.exports = router;
