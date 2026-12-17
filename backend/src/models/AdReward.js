const mongoose = require("mongoose");

// One row per rewarded ad AdMob confirmed (server-side verification). The
// unique transactionId means a redelivered callback can never pay twice.
const adRewardSchema = new mongoose.Schema(
  {
    transactionId: { type: String, required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    cents: { type: Number, required: true },
    credited: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("AdReward", adRewardSchema);
