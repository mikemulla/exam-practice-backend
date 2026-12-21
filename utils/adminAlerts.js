// Emails to the Bambo team about the admin login: every sign-in, a right password with a wrong
// code, and the lock after too many wrong tries. Sent to ADMIN_ALERT_EMAIL (default bamboexam@gmail.com).

const lagosTime = (d) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);

function deviceOf(ua = "") {
  const s = String(ua);
  const browser = /Edg\//.test(s) ? "Edge" : /OPR\/|Opera/.test(s) ? "Opera" : /SamsungBrowser/.test(s) ? "Samsung Internet" : /Chrome\//.test(s) ? "Chrome" : /Firefox\//.test(s) ? "Firefox" : /Safari\//.test(s) ? "Safari" : /node|undici/i.test(s) ? "a script" : "an unknown browser";
  const system = /Android/.test(s) ? "Android" : /iPhone|iPad/.test(s) ? "iPhone or iPad" : /Windows/.test(s) ? "Windows" : /Mac OS X|Macintosh/.test(s) ? "Mac" : /Linux/.test(s) ? "Linux" : "";
  return system ? `${browser} on ${system}` : browser;
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[c]);

const IF_NOT_YOU = [
  "On Render, open the backend's Environment settings and change ADMIN_SESSION_VERSION to a new value (for example the next number). Saving it signs out every admin session at once.",
  "Then change the admin password (ADMIN_PASSWORD_HASH) and set up the authenticator app again.",
];

function buildAdminAlert(kind, { at = new Date(), ip = "", userAgent = "", twoStep = false, lockedUntil = null, tries = 0, rightPassword = 0 } = {}) {
  const facts = [
    ["When", `${lagosTime(at)} (Lagos time)`],
    ["Device", deviceOf(userAgent)],
    ["Network address", ip || "unknown"],
  ];
  let subject, lead, steps;
  if (kind === "signin") {
    subject = "Bambo admin: new sign-in";
    lead = "Someone just signed in to Bambo admin.";
    facts.push(["Authenticator code", twoStep ? "Used" : "Not set up yet: the password alone was enough"]);
    steps = IF_NOT_YOU;
  } else if (kind === "wrong-code") {
    subject = "Bambo admin: right password, wrong code";
    lead = "Someone typed the right admin password but a wrong authenticator code. The authenticator stopped them. If it was you mistyping the code, ignore this.";
    steps = ["If it wasn't you, the admin password is known to someone else: change it (ADMIN_PASSWORD_HASH on Render) soon."];
  } else {
    subject = "Bambo admin: login locked for an hour";
    lead = `There were ${tries} wrong admin sign-in tries within an hour, so the admin login is locked until ${lagosTime(lockedUntil)} (Lagos time). Nobody can sign in until then, including you.`;
    facts.push(["Tries with the right password", String(rightPassword)]);
    steps = rightPassword
      ? ["Some tries had the right password, so it is known to someone else: change it (ADMIN_PASSWORD_HASH on Render)."]
      : ["If these weren't you, someone is guessing the password. The lock and the authenticator code keep them out; nothing else is needed."];
  }
  const html = `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;line-height:1.6">
<div style="background:#185FA5;color:#fff;padding:18px 22px;border-radius:10px 10px 0 0;font-weight:700;font-size:18px">${esc(subject)}</div>
<div style="border:1px solid #e2e8f0;border-top:none;padding:20px 22px;border-radius:0 0 10px 10px">
<p style="margin:0 0 14px">${esc(lead)}</p>
<table style="border-collapse:collapse;width:100%;font-size:14px">${facts.map(([k, v]) => `<tr><td style="padding:6px 0;color:#64748b;width:42%">${esc(k)}</td><td style="padding:6px 0;font-weight:600">${esc(v)}</td></tr>`).join("")}</table>
<p style="margin:16px 0 6px;font-weight:700">${kind === "signin" ? "If this wasn't you" : "What to do"}</p>
<ol style="margin:0;padding-left:20px;font-size:14px">${steps.map((s) => `<li style="margin-bottom:6px">${esc(s)}</li>`).join("")}</ol>
</div></div>`;
  const text = [lead, "", ...facts.map(([k, v]) => `${k}: ${v}`), "", kind === "signin" ? "If this wasn't you:" : "What to do:", ...steps.map((s, i) => `${i + 1}. ${s}`)].join("\n");
  return { subject, html, text };
}

const alertAddress = () => String(process.env.ADMIN_ALERT_EMAIL || "bamboexam@gmail.com").trim();

module.exports = { buildAdminAlert, deviceOf, lagosTime, alertAddress };
