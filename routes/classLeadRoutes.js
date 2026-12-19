const express = require("express");
const mongoose = require("mongoose");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");

// Students whose course and level has no subjects yet send us their course rep's phone number
// and/or a Google Drive link to past questions. Admins see them grouped by class on the Growth page.

const CLASS_REP_BADGE = {
  key: "class_rep",
  title: "Class Rep",
  icon: "📣",
  description: "Helped bring your class to Bambo",
};
const STATUSES = ["new", "contacted"];

const ref = (id) => String(id && typeof id === "object" && id._id ? id._id : id);

// Nigerian mobile numbers: 0803 000 0000, +234 803 000 0000 or 234803... -> "+2348030000000".
// Returns "" for an empty value and null for one that isn't a Nigerian mobile number.
function normalizePhone(raw) {
  const s = String(raw ?? "").replace(/[\s\-().]/g, "");
  if (!s) return "";
  const m = s.match(/^0([789][01]\d{8})$/) || s.match(/^\+?234([789][01]\d{8})$/);
  return m ? `+234${m[1]}` : null;
}

// Only https links on drive.google.com or docs.google.com. "" for empty, null for anything else.
function normalizeDrive(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.length > 500) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || !/^(drive|docs)\.google\.com$/i.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function createClassLeadRouter({
  User, Subject, Course, ClassLead, Badge,
  authenticateUser = verifyUserToken,
  authenticateAdmin = verifyAdminToken,
}) {
  const router = express.Router();

  const classOf = async (userId) => {
    if (!mongoose.isValidObjectId(String(userId))) return null;
    const user = await User.findById(userId).select("courseId level").lean();
    if (!user || !user.courseId || !user.level) return null;
    const subjects = await Subject.countDocuments({ courseId: user.courseId, level: user.level });
    return { user, hasSubjects: subjects > 0 };
  };

  // Does this student's class still need subjects, and have they already sent something?
  router.get("/me", authenticateUser, async (req, res) => {
    try {
      const found = await classOf(req.userId);
      if (!found) return res.status(404).json({ message: "Student not found" });
      if (found.hasSubjects) return res.json({ needed: false });
      const { user } = found;
      const [mine, classmates, course] = await Promise.all([
        ClassLead.findOne({ userId: user._id }).select("_id").lean(),
        User.countDocuments({ courseId: user.courseId, level: user.level }),
        Course.findById(user.courseId).select("name").lean(),
      ]);
      return res.json({
        needed: true,
        sent: Boolean(mine),
        courseName: course?.name || "",
        level: user.level,
        waiting: Math.max(0, classmates - 1),
      });
    } catch (error) {
      console.error("Class lead lookup error:", error);
      return res.status(500).json({ message: "Couldn't check your class just now." });
    }
  });

  // Send (or update) the course rep's number and/or a Drive link.
  router.post("/", authenticateUser, async (req, res) => {
    try {
      const repPhone = normalizePhone(req.body?.repPhone);
      const driveLink = normalizeDrive(req.body?.driveLink);
      if (repPhone === null) return res.status(400).json({ message: "Enter a Nigerian phone number, like 0803 000 0000." });
      if (driveLink === null) return res.status(400).json({ message: "That isn't a Google Drive link. It starts with https://drive.google.com/" });
      if (!repPhone && !driveLink) return res.status(400).json({ message: "Add your course rep's number or a Google Drive link." });

      const found = await classOf(req.userId);
      if (!found) return res.status(404).json({ message: "Student not found" });
      if (found.hasSubjects) return res.status(409).json({ message: "Your subjects are already on Bambo." });
      const { user } = found;

      const before = await ClassLead.countDocuments({ courseId: user.courseId, level: user.level, userId: { $ne: user._id } });
      await ClassLead.findOneAndUpdate(
        { userId: user._id },
        { $set: { courseId: user.courseId, level: user.level, repPhone, driveLink, status: "new" } },
        { upsert: true, setDefaultsOnInsert: true },
      );

      // The first student in a class to send something gets the Class Rep badge.
      let badge = null;
      if (before === 0 && Badge) {
        await Badge.updateOne(
          { userId: user._id, key: CLASS_REP_BADGE.key },
          { $setOnInsert: { userId: user._id, ...CLASS_REP_BADGE } },
          { upsert: true },
        ).then(() => { badge = { ...CLASS_REP_BADGE }; }).catch(() => {});
      }
      return res.json({ ok: true, badge });
    } catch (error) {
      console.error("Class lead save error:", error);
      return res.status(500).json({ message: "Couldn't send that just now. Please try again." });
    }
  });

  // Admin: classes with no subjects, biggest waiting list first, with what their students sent.
  router.get("/admin", authenticateAdmin, async (req, res) => {
    try {
      const group = { $group: { _id: { courseId: "$courseId", level: "$level" }, n: { $sum: 1 } } };
      const [userGroups, subjectGroups, leads] = await Promise.all([
        User.aggregate([group]),
        Subject.aggregate([group]),
        ClassLead.find({}).sort({ createdAt: -1 }).limit(3000).lean(),
      ]);
      const key = (c, l) => `${ref(c)}:${Number(l)}`;
      const withSubjects = new Set(subjectGroups.filter((g) => g._id?.courseId).map((g) => key(g._id.courseId, g._id.level)));
      const students = new Map(userGroups.filter((g) => g._id?.courseId && g._id?.level).map((g) => [key(g._id.courseId, g._id.level), g.n]));

      const rows = new Map();
      for (const [k, n] of students) {
        if (withSubjects.has(k)) continue;
        const [courseId, level] = k.split(":");
        rows.set(k, { courseId, level: Number(level), waiting: n, hasSubjects: false, leads: [] });
      }
      for (const lead of leads) {
        const k = key(lead.courseId, lead.level);
        if (!rows.has(k)) {
          rows.set(k, { courseId: ref(lead.courseId), level: Number(lead.level), waiting: students.get(k) || 0, hasSubjects: withSubjects.has(k), leads: [] });
        }
        rows.get(k).leads.push(lead);
      }

      const courseIds = [...new Set([...rows.values()].map((r) => r.courseId))].filter((id) => mongoose.isValidObjectId(id));
      const senderIds = [...new Set(leads.map((l) => ref(l.userId)))].filter((id) => mongoose.isValidObjectId(id));
      const [courses, senders] = await Promise.all([
        courseIds.length ? Course.find({ _id: { $in: courseIds } }).select("name").lean() : [],
        senderIds.length ? User.find({ _id: { $in: senderIds } }).select("fullName email").lean() : [],
      ]);
      const courseName = new Map(courses.map((c) => [ref(c._id), c.name]));
      const sender = new Map(senders.map((u) => [ref(u._id), u]));

      const out = [...rows.values()].map((r) => {
        const status = r.hasSubjects ? "added"
          : r.leads.some((l) => l.status === "contacted") ? "contacted"
            : r.leads.length ? "new" : "none";
        return {
          courseId: r.courseId,
          courseName: courseName.get(r.courseId) || "(deleted course)",
          level: r.level,
          waiting: r.waiting,
          status,
          leads: r.leads.map((l) => {
            const u = sender.get(ref(l.userId)) || {};
            return {
              id: ref(l._id),
              phone: l.repPhone || "",
              whatsapp: l.repPhone ? `https://wa.me/${l.repPhone.replace(/^\+/, "")}` : "",
              driveLink: l.driveLink || "",
              name: u.fullName || "(deleted student)",
              email: u.email || "",
              at: l.createdAt || null,
              updatedAt: l.updatedAt || null,
              status: l.status || "new",
            };
          }),
        };
      });
      const order = { new: 0, contacted: 1, none: 2, added: 3 };
      out.sort((a, b) => (a.status === "added") - (b.status === "added") || b.waiting - a.waiting || order[a.status] - order[b.status]);

      const open = out.filter((r) => r.status !== "added");
      return res.json({
        totals: {
          classes: open.length,
          withPhone: open.filter((r) => r.leads.some((l) => l.phone)).length,
          withDrive: open.filter((r) => r.leads.some((l) => l.driveLink)).length,
          waiting: open.reduce((s, r) => s + r.waiting, 0),
          added: out.length - open.length,
        },
        classes: out.slice(0, 300),
      });
    } catch (error) {
      console.error("Class leads admin error:", error);
      return res.status(500).json({ message: "Couldn't load classes just now." });
    }
  });

  router.put("/admin/:id", authenticateAdmin, async (req, res) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
      const status = String(req.body?.status || "");
      if (!STATUSES.includes(status)) return res.status(400).json({ message: "Status must be new or contacted" });
      const lead = await ClassLead.findByIdAndUpdate(req.params.id, { $set: { status } }, { returnDocument: "after" }).lean();
      if (!lead) return res.status(404).json({ message: "Not found" });
      return res.json({ id: ref(lead._id), status: lead.status });
    } catch (error) {
      console.error("Class lead status error:", error);
      return res.status(500).json({ message: "Couldn't save that just now." });
    }
  });

  return router;
}

function createDefaultClassLeadRouter() {
  return createClassLeadRouter({
    User: require("../models/User"),
    Subject: require("../models/Subject"),
    Course: require("../models/Course"),
    ClassLead: require("../models/ClassLead"),
    Badge: require("../models/Badge"),
  });
}

module.exports = { createClassLeadRouter, createDefaultClassLeadRouter, normalizePhone, normalizeDrive, CLASS_REP_BADGE };
