const mongoose = require("mongoose");
const Feedback = require("../models/Feedback");
const { notify } = require("../utils/notify");

const ALLOWED_CATEGORIES = new Set([
  "general",
  "bug",
  "feature",
  "account",
  "payment",
  "safety",
  "other",
]);
const ALLOWED_STATUSES = new Set(["open", "replied", "closed"]);
const ALLOWED_ROLES = new Set(["customer", "provider", "admin"]);

// POST /api/feedback — any authenticated Marketplace account
async function createFeedback(req, res) {
  try {
    const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    const requestedCategory = typeof req.body.category === "string"
      ? req.body.category.trim().toLowerCase()
      : "general";
    const category = ALLOWED_CATEGORIES.has(requestedCategory) ? requestedCategory : null;

    if (subject.length < 3 || subject.length > 120) {
      return res.status(400).json({ message: "Subject must contain between 3 and 120 characters." });
    }
    if (message.length < 10 || message.length > 5000) {
      return res.status(400).json({ message: "Message must contain between 10 and 5000 characters." });
    }
    if (!category) {
      return res.status(400).json({ message: "Select a valid feedback category." });
    }

    const userRole = req.auth?.role || req.user?.activeRole || "customer";
    const feedback = await Feedback.create({
      user: req.user._id,
      userRole: ALLOWED_ROLES.has(userRole) ? userRole : "customer",
      category,
      subject,
      message,
    });

    return res.status(201).json({
      message: "Feedback submitted. You can track its progress in your Support Centre.",
      feedback,
    });
  } catch (err) {
    console.error("[feedback] createFeedback error:", err);
    return res.status(500).json({ message: "Could not submit feedback." });
  }
}

// GET /api/feedback/mine — authenticated submitter's own records only
async function getMyFeedback(req, res) {
  try {
    const feedback = await Feedback.find({ user: req.user._id }).sort({ createdAt: -1 });
    return res.json({ feedback });
  } catch (err) {
    console.error("[feedback] getMyFeedback error:", err);
    return res.status(500).json({ message: "Could not fetch your feedback." });
  }
}

// GET /api/feedback — admin only; supports status and role filters
async function listFeedback(req, res) {
  try {
    const filter = {};
    if (req.query.status && req.query.status !== "all") {
      if (!ALLOWED_STATUSES.has(req.query.status)) {
        return res.status(400).json({ message: "Invalid feedback status filter." });
      }
      filter.status = req.query.status;
    }
    if (req.query.role && req.query.role !== "all") {
      if (!ALLOWED_ROLES.has(req.query.role)) {
        return res.status(400).json({ message: "Invalid submitter role filter." });
      }
      filter.userRole = req.query.role;
    }
    if (req.query.category && req.query.category !== "all") {
      if (!ALLOWED_CATEGORIES.has(req.query.category)) {
        return res.status(400).json({ message: "Invalid feedback category filter." });
      }
      filter.category = req.query.category;
    }

    const feedback = await Feedback.find(filter)
      .populate("user", "name email avatar activeRole")
      .sort({ createdAt: -1 });
    return res.json({ feedback });
  } catch (err) {
    console.error("[feedback] listFeedback error:", err);
    return res.status(500).json({ message: "Could not fetch feedback." });
  }
}

// PATCH /api/feedback/:id/reply — admin only
async function replyToFeedback(req, res) {
  try {
    const reply = typeof req.body.reply === "string" ? req.body.reply.trim() : "";
    if (!reply || reply.length > 5000) {
      return res.status(400).json({ message: "Reply must contain between 1 and 5000 characters." });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid feedback ID." });
    }

    const feedback = await Feedback.findById(req.params.id);
    if (!feedback) return res.status(404).json({ message: "Feedback not found." });

    feedback.adminReply = reply;
    feedback.status = "replied";
    await feedback.save();

    // Notifications must point to the correct role's Support Centre. Keep the
    // successful admin reply successful even if the notification provider fails.
    const role = feedback.userRole === "provider" ? "provider" : "customer";
    const supportPath = role === "provider" ? "/provider/support" : "/dashboard/support";
    try {
      await notify({
        userId: feedback.user,
        type: "feedback",
        title: "We replied to your feedback",
        message: reply.slice(0, 80),
        link: `${supportPath}#feedback-${feedback._id}`,
      });
    } catch (notificationError) {
      console.error("[feedback] reply notification failed:", notificationError);
    }

    return res.json({ message: "Reply posted.", feedback });
  } catch (err) {
    console.error("[feedback] replyToFeedback error:", err);
    return res.status(500).json({ message: "Could not post reply." });
  }
}

// PATCH /api/feedback/:id/close — admin only
async function closeFeedback(req, res) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid feedback ID." });
    }
    const feedback = await Feedback.findByIdAndUpdate(
      req.params.id,
      { status: "closed" },
      { new: true, runValidators: true }
    );
    if (!feedback) return res.status(404).json({ message: "Feedback not found." });
    return res.json({ message: "Marked as closed.", feedback });
  } catch (err) {
    console.error("[feedback] closeFeedback error:", err);
    return res.status(500).json({ message: "Could not update feedback." });
  }
}

module.exports = { createFeedback, getMyFeedback, listFeedback, replyToFeedback, closeFeedback };
