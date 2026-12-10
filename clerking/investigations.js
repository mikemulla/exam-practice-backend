// Matches what a student types ("FBC", "chest xray", "U&E") to the case's investigation results.
// Unknown or unlisted tests are "not available", never invented.
const ALIASES = [
  [/full blood|\bfbc\b|\bcbc\b|blood count|haemoglobin|hemoglobin|\bhb\b|\bpcv\b|haematocrit/, "full blood count"],
  [/electrolyte|e\s*\/?\s*u\s*\/?\s*cr|\bu\s*&\s*e\b|\bued?\b|urea|creatinine|kidney function|renal function/, "electrolytes"],
  [/urinalysis|urine (test|dipstick|analysis)|dipstick/, "urinalysis"],
  [/fasting (blood )?(sugar|glucose)|\bfbs\b/, "fasting blood sugar"],
  [/random blood (sugar|glucose)|\brbs\b|hba1c|blood (sugar|glucose)|glucose/, "blood sugar"],
  [/lipid|cholesterol/, "lipid"],
  [/\becg\b|\bekg\b|electrocardiog/, "ecg"],
  [/chest x|\bcxr\b|chest radiograph|chest film/, "chest x-ray"],
  [/\becho\b|echocardiog/, "echocardiogram"],
  [/ultrasound|\buss\b|\busg\b|abdominal scan/, "ultrasound"],
  [/\bbnp\b|natriuretic/, "bnp"],
  [/\blft\b|liver function/, "liver function"],
  [/\bpt\b|\binr\b|clotting|coagulation|prothrombin/, "pt/inr"],
  [/hbsag|hepatitis|\bhiv\b|retroviral|\bhcv\b|viral (screen|serology|markers)/, "viral screening"],
  [/hbv dna|viral load/, "hbv dna"],
  [/\bafp\b|alpha.?feto/, "alpha-fetoprotein"],
  [/paracentesis|ascitic|abdominal tap/, "paracentesis"],
  [/triphasic|ct (scan )?(of )?(the )?abdomen|abdominal ct|ct abdo/, "ct abdomen"],
  [/endoscopy|\bogd\b|\begd\b|gastroscopy/, "endoscopy"],
  [/ct (scan )?(of )?(the )?(brain|head)|brain ct|head ct|cranial ct/, "ct brain"],
  [/carotid|doppler/, "carotid"],
  [/\bmp\b|malaria|\brdt\b|blood film/, "malaria"],
  [/genotype|electrophoresis/, "genotype"],
  [/genotype|electrophoresis/, "electrophoresis"],
  [/\bpcv\b|packed cell/, "packed cell"],
  [/\bpcv\b|packed cell/, "pcv"],
  [/cross.?match|group(ing)? (and|&) (cross|x)|\bgxm\b/, "cross"],
  [/culture|\bm\s*\/\s*c\s*\/\s*s\b|\bmcs\b/, "culture"],
  [/pregnancy test|\bu?hcg\b|beta.?hcg|β.?hcg/, "pregnancy"],
  [/pregnancy test|\bu?hcg\b|beta.?hcg|β.?hcg/, "hcg"],
  [/\bcsf\b|lumbar puncture|\blp\b/, "csf"],
  [/\bcsf\b|lumbar puncture|\blp\b/, "lumbar"],
  [/sputum|\bafb\b|gene ?xpert|\bzn\b/, "sputum"],
  [/thyroid|\btft\b|\btsh\b|\bt3\b|\bt4\b/, "thyroid"],
  [/\bpsa\b|prostate.?specific/, "psa"],
  [/\bsbr\b|bilirubin/, "bilirubin"],
  [/biopsy|histolog|\bfnac?\b/, "biopsy"],
  [/biopsy|histolog|\bfnac?\b/, "histolog"],
  [/mammo/, "mammogra"],
  [/abdominal x|\baxr\b|plain abdominal|(erect|supine) abdominal/, "abdominal x-ray"],
  [/blood gas|\babg\b/, "blood gas"],
  [/widal|typhoid/, "widal"],
  [/stool/, "stool"],
];

const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

function matchInvestigations(c, request) {
  const text = norm(request);
  if (!text) return [];
  const keys = Object.keys(c.investigations || {});
  const hits = new Set();
  for (const key of keys) if (text.includes(norm(key))) hits.add(key); // typed the exact name
  // Short names a case lists for its own tests (e.g. "MP", "SBR", "genotype").
  for (const key of keys) {
    for (const alias of c.testAliases?.[key] || []) {
      const a = norm(alias).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (a && new RegExp(`(^|[^a-z0-9])${a}($|[^a-z0-9])`).test(text)) hits.add(key);
    }
  }
  for (const [pattern, label] of ALIASES) {
    if (!pattern.test(text)) continue;
    for (const key of keys) if (norm(key).includes(label)) hits.add(key);
  }
  return keys.filter((k) => hits.has(k)); // keep the case's order
}

module.exports = { matchInvestigations, ALIASES };
