const mongoose = require("mongoose");

const feedbackSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userRole: {
      type: String,
      enum: ["customer", "provider", "admin"],
      default: "customer",
      required: true,
      index: true,
    },
    category: {
      type: String,
      enum: ["general", "bug", "feature", "account", "payment", "safety", "other"],
      default: "general",
      index: true,
    },
    subject: { type: String, required: true, trim: true, maxlength: 120 },
    message: { type: String, required: true, trim: true, maxlength: 5000 },
    status: { type: String, enum: ["open", "replied", "closed"], default: "open" },
    adminReply: { type: String, default: "", maxlength: 5000 },
  },
  { timestamps: true }
);

feedbackSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model("Feedback", feedbackSchema);
