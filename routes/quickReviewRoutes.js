const express = require("express");
const mongoose = require("mongoose");

const QuickReview = require("../models/QuickReview");
const Subject = require("../models/Subject");
const Topic = require("../models/Topic");
const User = require("../models/User");
const { canAccessSubject } = require("../utils/levelAccess");
const {
  verifyAdminToken,
  verifyUserToken,
} = require("../middleware/authMiddleware");

const router = express.Router();

function validObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value);
}

function cleanArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || "").trim()).filter(Boolean);
  }

  if (typeof value === "string") {
    return value
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function cleanSections(value) {
  if (!Array.isArray(value)) return [];

  return value
    .map((section) => ({
      heading: String(section.heading || "").trim(),
      points: cleanArray(section.points),
    }))
    .filter((section) => section.heading && section.points.length > 0);
}

function buildPayload(body) {
  return {
    subjectId: body.subjectId,
    topicId: body.topicId,
    summary: String(body.summary || "").trim(),
    sections: cleanSections(body.sections),
    extraNotes: String(body.extraNotes || "").trim(),
    isPublished:
      typeof body.isPublished === "boolean" ? body.isPublished : true,
  };
}

async function validateSubjectAndTopic(subjectId, topicId) {
  if (!validObjectId(subjectId) || !validObjectId(topicId)) {
    return "Invalid subject or topic ID.";
  }

  const [subject, topic] = await Promise.all([
    Subject.findById(subjectId),
    Topic.findById(topicId),
  ]);

  if (!subject) return "Subject not found.";
  if (!topic) return "Topic not found.";

  const topicSubjectId =
    topic.subjectId?._id || topic.subject?._id || topic.subjectId || topic.subject;

  if (String(topicSubjectId) !== String(subjectId)) {
    return "Selected topic does not belong to the selected subject.";
  }

  return "";
}

router.get("/admin/topics/:subjectId", verifyAdminToken, async (req, res) => {
  try {
    const { subjectId } = req.params;

    if (!validObjectId(subjectId)) {
      return res.status(400).json({ message: "Invalid subject ID." });
    }

    const topics = await Topic.find({ subjectId }).sort({ name: 1 }).lean();

    res.json({ topics, data: topics });
  } catch (error) {
    console.error("Admin quick review topics fetch error:", error);
    res.status(500).json({ message: "Failed to fetch subject topics." });
  }
});

router.get("/subject/:subjectId", verifyUserToken, async (req, res) => {
  try {
    const { subjectId } = req.params;

    if (!validObjectId(subjectId)) {
      return res.status(400).json({ message: "Invalid subject ID." });
    }

    const [user, subject] = await Promise.all([
      User.findById(req.userId).select("courseId level").lean(),
      Subject.findById(subjectId).select("courseId level").lean(),
    ]);
    if (!user) return res.status(404).json({ message: "User not found." });
    if (!subject) return res.status(404).json({ message: "Subject not found." });
    if (!canAccessSubject(subject, user)) {
      return res.status(403).json({ message: "You are not allowed to access this subject." });
    }

    const reviews = await QuickReview.find({
      subjectId,
      isPublished: true,
    })
      .populate("topicId", "name")
      .populate("subjectId", "name level courseId")
      .sort({ updatedAt: -1 })
      .lean();

    res.json({ reviews, data: reviews });
  } catch (error) {
    console.error("Fetch quick reviews error:", error);
    res.status(500).json({ message: "Failed to fetch quick reviews." });
  }
});

router.get("/topic/:topicId", verifyUserToken, async (req, res) => {
  try {
    const { topicId } = req.params;

    if (!validObjectId(topicId)) {
      return res.status(400).json({ message: "Invalid topic ID." });
    }

    const review = await QuickReview.findOne({
      topicId,
      isPublished: true,
    })
      .populate("topicId", "name")
      .populate({
        path: "subjectId",
        select: "name level courseId",
        populate: { path: "courseId", select: "name" },
      })
      .lean();

    if (!review) {
      return res.status(404).json({ message: "Quick review not found." });
    }

    const user = await User.findById(req.userId).select("courseId level").lean();
    if (!user) return res.status(404).json({ message: "User not found." });
    if (!canAccessSubject(review.subjectId, user)) {
      return res.status(403).json({ message: "You are not allowed to access this quick review." });
    }

    res.json({ review });
  } catch (error) {
    console.error("Fetch quick review error:", error);
    res.status(500).json({ message: "Failed to fetch quick review." });
  }
});

router.get("/admin/all", verifyAdminToken, async (req, res) => {
  try {
    const query = {};

    if (req.query.subjectId && validObjectId(req.query.subjectId)) {
      query.subjectId = req.query.subjectId;
    }

    if (req.query.topicId && validObjectId(req.query.topicId)) {
      query.topicId = req.query.topicId;
    }

    if (req.query.status === "published") query.isPublished = true;
    if (req.query.status === "draft") query.isPublished = false;

    const reviews = await QuickReview.find(query)
      .populate("topicId", "name")
      .populate({
        path: "subjectId",
        select: "name level courseId",
        populate: { path: "courseId", select: "name" },
      })
      .sort({ updatedAt: -1 })
      .lean();

    res.json({ reviews, data: reviews });
  } catch (error) {
    console.error("Admin quick reviews fetch error:", error);
    res.status(500).json({ message: "Failed to fetch quick reviews." });
  }
});

router.post("/", verifyAdminToken, async (req, res) => {
  try {
    const payload = buildPayload(req.body);

    const validationError = await validateSubjectAndTopic(
      payload.subjectId,
      payload.topicId,
    );

    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    if (!payload.summary && payload.sections.length === 0 && !payload.extraNotes) {
      return res.status(400).json({
        message: "Add summary, sections, or extra notes before saving.",
      });
    }

    const existing = await QuickReview.findOne({ topicId: payload.topicId });

    if (existing) {
      return res.status(409).json({
        message: "A quick review already exists for this topic. Edit it instead.",
      });
    }

    const review = await QuickReview.create(payload);

    res.status(201).json({
      message: "Quick review created successfully.",
      review,
    });
  } catch (error) {
    console.error("Create quick review error:", error);
    res.status(500).json({ message: "Failed to create quick review." });
  }
});

router.post("/admin/bulk-import", verifyAdminToken, async (req, res) => {
  try {
    const { subjectId, topicId, item } = req.body;

    const validationError = await validateSubjectAndTopic(subjectId, topicId);

    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return res.status(400).json({
        message: "Bulk import body must contain one JSON object in the item field.",
      });
    }

    const payload = buildPayload({
      subjectId,
      topicId,
      summary: item.summary,
      sections: item.sections,
      extraNotes: item.extraNotes,
      isPublished:
        typeof item.isPublished === "boolean" ? item.isPublished : true,
    });

    if (!payload.summary && payload.sections.length === 0 && !payload.extraNotes) {
      return res.status(400).json({
        message: "Add summary, sections, or extra notes before importing.",
      });
    }

    const existing = await QuickReview.findOne({ topicId });

    if (existing) {
      const review = await QuickReview.findByIdAndUpdate(existing._id, payload, {
        new: true,
      });

      return res.json({
        message: "Quick review updated successfully.",
        updated: true,
        review,
      });
    }

    const review = await QuickReview.create(payload);

    res.status(201).json({
      message: "Quick review created successfully.",
      created: true,
      review,
    });
  } catch (error) {
    console.error("Topic-based bulk import quick review error:", error);
    res.status(500).json({ message: "Bulk import failed." });
  }
});

router.put("/:id", verifyAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!validObjectId(id)) {
      return res.status(400).json({ message: "Invalid quick review ID." });
    }

    const payload = buildPayload(req.body);

    const validationError = await validateSubjectAndTopic(
      payload.subjectId,
      payload.topicId,
    );

    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    if (!payload.summary && payload.sections.length === 0 && !payload.extraNotes) {
      return res.status(400).json({
        message: "Add summary, sections, or extra notes before saving.",
      });
    }

    const duplicate = await QuickReview.findOne({
      _id: { $ne: id },
      topicId: payload.topicId,
    });

    if (duplicate) {
      return res.status(409).json({
        message: "Another quick review already exists for this topic.",
      });
    }

    const review = await QuickReview.findByIdAndUpdate(id, payload, {
      new: true,
    });

    if (!review) {
      return res.status(404).json({ message: "Quick review not found." });
    }

    res.json({
      message: "Quick review updated successfully.",
      review,
    });
  } catch (error) {
    console.error("Update quick review error:", error);
    res.status(500).json({ message: "Failed to update quick review." });
  }
});

router.delete("/:id", verifyAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!validObjectId(id)) {
      return res.status(400).json({ message: "Invalid quick review ID." });
    }

    const review = await QuickReview.findByIdAndDelete(id);

    if (!review) {
      return res.status(404).json({ message: "Quick review not found." });
    }

    res.json({ message: "Quick review deleted successfully." });
  } catch (error) {
    console.error("Delete quick review error:", error);
    res.status(500).json({ message: "Failed to delete quick review." });
  }
});

module.exports = router;
