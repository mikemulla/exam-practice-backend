const net = require("node:net");

const clean = (value) => {
  const ip = String(value || "").trim().replace(/^::ffff:(?=\d+\.)/i, "");
  return net.isIP(ip) ? ip : "";
};

// The visitor's own address. Render sits behind Cloudflare, which always writes the real address into
// CF-Connecting-IP and replaces anything the visitor put there. X-Forwarded-For can be made up by the
// visitor, so it is only used when the Cloudflare header is missing. req.ip on Render is Render's own proxy.
function clientIp(req) {
  return clean(req.headers["cf-connecting-ip"]) || clean(String(req.headers["x-forwarded-for"] || "").split(",")[0]) || clean(req.ip) || "unknown";
}

// The address used for counting. One home or phone usually owns a whole IPv6 /64 block and can switch
// address inside it, so the block counts as one visitor.
function clientKey(req) {
  const ip = clientIp(req);
  if (net.isIP(ip) !== 6) return ip;
  const [head, tail = ""] = ip.split("%")[0].toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

module.exports = { clientIp, clientKey };
