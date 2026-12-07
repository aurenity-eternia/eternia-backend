const express = require("express");
const { requireAuth } = require("../middleware/auth");
const authController = require("../controllers/authController");

const router = express.Router();

router.get("/check-username/:username", authController.checkUsername);
router.post("/validate-spoc", authController.validateSpoc);
router.post("/validate-qr", authController.validateQr);
router.post("/register", authController.register);
router.post("/login", authController.login);

// Recovery questions setup & password reset
router.get("/recovery-questions", authController.getRecoveryQuestionsList);
router.post("/recovery-questions", authController.setupRecoveryQuestions);
router.post("/forgot-password/questions", authController.fetchUserRecoveryQuestions);
router.post("/forgot-password/verify-questions", authController.verifyUserRecoveryAnswers);
router.post("/forgot-password/reset", authController.resetPassword);

// SPOC student registration
router.get("/spoc/:code", authController.verifySpocCode);
router.post("/register-spoc", authController.registerWithSpocCode);

// Protected user endpoints
router.get("/me", requireAuth, authController.me);
router.post("/change-password", requireAuth, authController.changePassword);
router.post("/redeem-referral", requireAuth, authController.redeemReferralCode);

module.exports = router;