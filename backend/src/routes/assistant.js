const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { protect } = require("../middleware/auth");
const { conversations, newConversation, switchConversation, deleteConversation, usage, chat, cont, status, history, reset, notify, models, extract, undo, memory, forget } = require("../controllers/assistant");

const google = require("../controllers/google");

const router = express.Router();
const chatLimit = rateLimit({ windowMs: 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false, message: { code: "RATE_LIMIT", message: "You're sending messages too fast. Wait a minute, then try again." } });
// Called by the claw service with the shared token (no user login).
router.post("/internal/notify", notify);
router.get("/status", protect, status);
router.get("/models", protect, models);
router.get("/history", protect, history);
router.delete("/history", protect, reset);
router.post("/chat", protect, chatLimit, chat);
router.post("/history/undo", protect, chatLimit, undo);
router.get("/usage", protect, usage);
router.get("/conversations", protect, conversations);
router.post("/conversations/new", protect, chatLimit, newConversation);
router.post("/conversations/switch", protect, chatLimit, switchConversation);
router.delete("/conversations", protect, chatLimit, deleteConversation);
router.get("/memory", protect, memory);
router.delete("/memory", protect, forget);
router.post("/extract", protect, chatLimit, extract);
router.post("/continue", protect, chatLimit, cont);
const googleLimit = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { message: "Please wait a moment." } });
router.get("/google/callback", google.callback); // Google redirects the browser here
router.get("/google/status", protect, google.status);
router.post("/google/connect", protect, googleLimit, google.connect);
router.post("/google/disconnect", protect, google.disconnect);
router.post("/google/run", protect, googleLimit, google.runTool);
module.exports = router;
