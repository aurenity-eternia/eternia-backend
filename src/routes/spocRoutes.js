const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const staffCtrl = require("../controllers/staffController");

const router = express.Router();
router.use(requireAuth, allowRoles("SPOC", "ADMIN"));

router.get("/dashboard", staffCtrl.getSpocDashboard);
router.post("/credentials", staffCtrl.generateSpocCredential);

module.exports = router;