const mongoose = require("mongoose");

// A user's Google connection for the AI Assistant (Gmail / Drive). Only the
// refresh token is kept, encrypted with GOOGLE_TOKEN_KEY; access tokens live in
// memory for under an hour. The token never goes to the app or the AI service.
const googleLinkSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    email: { type: String, default: "" },
    scope: { type: String, default: "" },
    refresh_token_enc: { type: String, required: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("GoogleLink", googleLinkSchema);
