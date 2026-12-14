// USMLE "Read by system": integrated notes for each system, written as plain text files in
// usmle/reading/<system-id>.md and read once when the server starts.
//
// File format (one block per line, blank lines between blocks are optional):
//   # System name                      (first line; the name itself comes from taxonomy.json)
//   > Opening paragraph                (before the first section)
//   ## Section title {topic-id} [phys, path, pharm]
//        {topic-id} links the section to a bank topic; [..] lists the subjects woven into it
//   A paragraph on one line.
//   - A bullet
//   | Column | Column |                (first row is the heading row; a blank line starts a new table)
//   ! Exam trap: a call-out            (text before the colon is its label)
// Inside any text: **bold**, *italic*, \* for a plain asterisk and [[words to highlight|topic-id]] (a link to a bank topic).
const fs = require("fs");
const path = require("path");
const { taxonomy, TOPICS } = require("./index");

const DIR = path.join(__dirname, "reading");
const SUBJECT_LABELS = {
  anat: "Anatomy", embryo: "Embryology", histo: "Histology", phys: "Physiology", path: "Pathology", pharm: "Pharmacology",
  micro: "Microbiology", biochem: "Biochemistry", genetics: "Genetics", immuno: "Immunology", behav: "Behavioral science",
  biostat: "Biostatistics", epi: "Epidemiology", ethics: "Ethics",
};
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const STAR = "\u0000"; // a written \* (a literal asterisk, as in HLA-B\*15:02)
function inline(raw, where) {
  const text = raw.replace(/\\\*/g, STAR);
  const out = [];
  const re = /\*\*(.+?)\*\*|\*([^*\s][^*]*?)\*|\[\[(.+?)\|([a-z0-9-]+)\]\]/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: m[1], b: true });
    else if (m[2] !== undefined) out.push({ t: m[2], i: true });
    else {
      if (!TOPICS.has(m[4])) throw new Error(`${where}: unknown topic "${m[4]}"`);
      out.push({ t: m[3], topic: m[4] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ t: text.slice(last) });
  if (/\*|\[\[|\]\]/.test(out.map((x) => x.t).join(""))) throw new Error(`${where}: unclosed *, ** or [[ ]] (write \\* for a plain asterisk)`);
  for (const x of out) x.t = x.t.split(STAR).join("*");
  return out;
}
const plain = (tokens) => tokens.map((x) => x.t).join("");

function parse(systemId, source) {
  const lines = source.split(/\r?\n/);
  const where = (i) => `${systemId}.md line ${i + 1}`;
  const doc = { id: systemId, intro: [], sections: [] };
  const leaves = new Map(); // leaf id -> { text, section }
  let sec = null, words = 0, gap = false; // a blank line ends a list or table
  const leaf = (id, tokens) => {
    const text = plain(tokens);
    words += text.split(/\s+/).filter(Boolean).length;
    if (sec) leaves.set(id, { text, section: sec.id });
    return { id, x: tokens };
  };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) { gap = true; return; }
    if (i === 0 && line.startsWith("# ")) return;
    const joined = !gap;
    gap = false;
    if (line.startsWith("## ")) {
      const m = /^##\s+(.+?)(?:\s+\{([a-z0-9-]+)\})?(?:\s+\[([^\]]*)\])?$/.exec(line);
      if (!m) throw new Error(`${where(i)}: bad section heading`);
      const topic = m[2] || null;
      if (topic && TOPICS.get(topic)?.system !== systemId) throw new Error(`${where(i)}: topic "${topic}" is not in this system`);
      const subjects = (m[3] || "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        if (!SUBJECT_LABELS[s]) throw new Error(`${where(i)}: unknown subject "${s}"`);
        return SUBJECT_LABELS[s];
      });
      sec = { id: topic || slug(m[1]), title: m[1], topic, subjects, blocks: [] };
      if (doc.sections.some((s) => s.id === sec.id)) throw new Error(`${where(i)}: section "${sec.id}" appears twice`);
      doc.sections.push(sec);
      return;
    }
    if (!sec) {
      if (!line.startsWith("> ")) throw new Error(`${where(i)}: text before the first section must start with "> "`);
      doc.intro.push(leaf(`intro/${doc.intro.length}`, inline(line.slice(2), where(i))));
      return;
    }
    const n = sec.blocks.length, prev = joined ? sec.blocks[n - 1] : null, id = `${sec.id}/${n}`;
    if (line.startsWith("- ")) {
      const list = prev?.type === "ul" ? prev : (sec.blocks.push({ type: "ul", items: [] }), sec.blocks[n]);
      const bi = sec.blocks.indexOf(list);
      list.items.push(leaf(`${sec.id}/${bi}.${list.items.length}`, inline(line.slice(2), where(i))));
    } else if (line.startsWith("|")) {
      const cells = line.replace(/^\||\|$/g, "").match(/(?:\[\[[^\]]*\]\]|[^|])+|(?<=\|)(?=\|)|^(?=\|)|(?<=\|)$/g).map((c) => c.trim());
      const table = prev?.type === "table" ? prev : (sec.blocks.push({ type: "table", rows: [] }), sec.blocks[n]);
      const bi = sec.blocks.indexOf(table);
      if (table.rows.length && table.rows[0].length !== cells.length) throw new Error(`${where(i)}: table row has ${cells.length} cells, the heading has ${table.rows[0].length}`);
      const r = table.rows.length;
      table.rows.push(cells.map((c, ci) => leaf(`${sec.id}/${bi}.${r}.${ci}`, inline(c, where(i)))));
    } else if (line.startsWith("! ")) {
      const m = /^!\s+([^:]{2,30}):\s+(.+)$/.exec(line);
      if (!m) throw new Error(`${where(i)}: a call-out needs "! Label: text"`);
      sec.blocks.push({ type: "note", label: m[1], ...leaf(id, inline(m[2], where(i))) });
    } else {
      sec.blocks.push({ type: "p", ...leaf(id, inline(line, where(i))) });
    }
  });
  if (!doc.sections.length) throw new Error(`${systemId}.md has no sections`);
  for (const s of doc.sections) {
    if (!s.blocks.length) throw new Error(`${systemId}.md: section "${s.title}" is empty`);
    for (const b of s.blocks) if (b.type === "table" && b.rows.length < 2) throw new Error(`${systemId}.md: a table in "${s.title}" has no rows`);
  }
  doc.words = words;
  doc.minutes = Math.max(1, Math.round(words / 200));
  return { doc, leaves };
}

const tokensOf = (sec) => sec.blocks.flatMap((b) => (b.type === "ul" ? b.items : b.type === "table" ? b.rows.flat() : [b])).flatMap((l) => l.x);

// Builds the readings from { system id: file text }, in taxonomy order. A system without a file
// is simply not offered yet.
function build(sources) {
  const systems = new Map(); // id -> { doc, leaves, order, topics }
  const topicHome = new Map(); // topic id -> { system, section }
  const errors = [];
  for (const s of taxonomy.systems) {
    if (typeof sources[s.id] !== "string") continue;
    let parsed;
    try {
      parsed = parse(s.id, sources[s.id]);
    } catch (e) {
      // A mistake in one file must not take the site down: leave that system out and say why.
      errors.push(e.message);
      console.error("USMLE reading skipped:", e.message);
      continue;
    }
    parsed.order = new Map([...parsed.leaves.keys()].map((id, i) => [id, i]));
    parsed.topics = new Set(parsed.doc.sections.flatMap((sec) => [sec.topic, ...tokensOf(sec).map((x) => x.topic)]).filter(Boolean));
    parsed.doc.name = s.name;
    parsed.doc.group = s.group;
    systems.set(s.id, parsed);
    for (const sec of parsed.doc.sections) if (sec.topic) topicHome.set(sec.topic, { system: s.id, section: sec.id });
  }
  return { systems, topicHome, errors };
}
function load(dir = DIR) {
  const sources = {};
  for (const s of taxonomy.systems) {
    const file = path.join(dir, `${s.id}.md`);
    if (fs.existsSync(file)) sources[s.id] = fs.readFileSync(file, "utf8");
  }
  return build(sources);
}

module.exports = { load, build, parse, SUBJECT_LABELS };
