const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { protect } = require("../middleware/auth");
const { chat, cont, status, history, reset } = require("../controllers/assistant");

const router = express.Router();
const chatLimit = rateLimit({ windowMs: 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { message: "Please wait a moment before asking again." } });
router.get("/status", protect, status);
router.get("/history", protect, history);
router.delete("/history", protect, reset);
router.post("/chat", protect, chatLimit, chat);
router.post("/continue", protect, chatLimit, cont);
module.exports = router;
