const express = require("express");
const { sendEmail } = require("../utils/emailClient");
const { subjectRequestLimiter } = require("../middleware/rateLimiter");

const router = express.Router();

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getContactReceiverEmail() {
  return process.env.REQUEST_RECEIVER_EMAIL || process.env.EMAIL_USER;
}

async function sendContactEmail({ name, email, category, subject, message }) {
  const to = getContactReceiverEmail();

  if (!to) {
    throw new Error("REQUEST_RECEIVER_EMAIL is not configured");
  }

  return sendEmail({
    to,
    subject: `New Contact Message: ${subject}`,
    text: `New contact message

Name: ${name}
Email: ${email}
Category: ${category}
Subject: ${subject}

Message:
${message}`,
    html: `
      <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto;">
        <h2 style="color:#0f172a;">New Contact Message</h2>

        <p><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p><strong>Category:</strong> ${escapeHtml(category)}</p>
        <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>

        <hr />

        <p><strong>Message:</strong></p>
        <p style="white-space: pre-line; color:#475569;">${escapeHtml(message)}</p>
      </div>
    `,
  });
}

router.post("/", subjectRequestLimiter, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim();
    const category = String(req.body.category || "").trim();
    const subject = String(req.body.subject || "").trim();
    const message = String(req.body.message || "").trim();
    const website = String(req.body.website || "").trim();

    if (website) {
      return res.status(202).json({
        message: "Message received.",
      });
    }

    if (!name || !email || !category || !subject || !message) {
      return res.status(400).json({
        message: "Please complete all contact form fields.",
      });
    }

    res.status(202).json({
      message: "Message received and will be reviewed.",
    });

    sendContactEmail({
      name,
      email,
      category,
      subject,
      message,
    })
      .then(() => {
        console.log(`Contact email sent to ${getContactReceiverEmail()}`);
      })
      .catch((mailError) => {
        console.error("Brevo contact email failed. Message was received:", {
          email,
          error: mailError,
        });
      });
  } catch (error) {
    console.error("Contact form error:", error);
    res.status(500).json({ message: "Failed to receive contact message." });
  }
});

module.exports = router;
