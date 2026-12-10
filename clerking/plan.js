// The cases the generator writes (scripts/generate-clerking-cases.js). Cases already in cases/ are skipped.
// "diagnosis" is the intended answer; the generator writes the whole case around it.
// Patient hints keep the 40 cases varied (each case is written separately and can't see the others).
const MED = { posting: "medicine" };
const SUR = { posting: "surgery" };
const PAED = { posting: "paediatrics", levels: [500] };
const OBG = { posting: "obgyn", levels: [500] };

module.exports = [
  // Medicine (med-01 to med-03 already exist)
  { ...MED, id: "med-04", levels: [400, 600], difficulty: "core", ward: "Medical ward", diagnosis: "Type 2 diabetes mellitus with an infected diabetic foot ulcer (Wagner grade 3) and poor glycaemic control", patient: "56, male, Igbo trader in Onitsha", speaker: "patient" },
  { ...MED, id: "med-05", levels: [600], difficulty: "final", ward: "Medical emergency", diagnosis: "Chronic kidney disease stage 5 from hypertensive nephrosclerosis, presenting with uraemic symptoms and fluid overload", patient: "44, male, Yoruba commercial bus driver in Lagos", speaker: "patient" },
  { ...MED, id: "med-06", levels: [400, 600], difficulty: "core", ward: "Medical ward", diagnosis: "Smear-positive pulmonary tuberculosis with newly diagnosed HIV infection", patient: "32, female, Tiv hairdresser in Makurdi", speaker: "patient" },
  { ...MED, id: "med-07", levels: [400, 600], difficulty: "core", ward: "Medical emergency", diagnosis: "Sickle cell anaemia (HbSS) in vaso-occlusive (bone pain) crisis precipitated by malaria", patient: "22, male, Edo university student in Benin City", speaker: "patient" },
  { ...MED, id: "med-08", levels: [600], difficulty: "final", ward: "Medical ward", diagnosis: "Chronic rheumatic heart disease with mitral regurgitation and stenosis in congestive cardiac failure with atrial fibrillation", patient: "27, female, Hausa housewife in Kano", speaker: "patient" },
  { ...MED, id: "med-09", levels: [400, 600], difficulty: "core", ward: "Medical emergency", diagnosis: "Right lower lobe community-acquired (lobar) pneumonia", patient: "61, male, Ijaw retired fisherman in Yenagoa", speaker: "patient" },
  { ...MED, id: "med-10", levels: [600], difficulty: "final", ward: "Medical outpatient clinic", diagnosis: "Graves' disease with thyrotoxicosis", patient: "35, female, Yoruba secondary school teacher in Ibadan", speaker: "patient" },

  // Surgery
  { ...SUR, id: "sur-01", levels: [400, 600], difficulty: "core", ward: "Surgical emergency", diagnosis: "Benign prostatic hyperplasia presenting with acute urinary retention", patient: "68, male, Yoruba retired farmer near Ogbomoso", speaker: "patient" },
  { ...SUR, id: "sur-02", levels: [400, 600], difficulty: "core", ward: "Surgical outpatient clinic", diagnosis: "Locally advanced carcinoma of the left breast (T4b N1 M0) with late presentation after herbal treatment", patient: "47, female, Igbo market trader in Aba", speaker: "patient" },
  { ...SUR, id: "sur-03", levels: [400, 600], difficulty: "core", ward: "Surgical outpatient clinic", diagnosis: "Non-toxic multinodular goitre with compressive symptoms", patient: "42, female, Hausa farmer's wife from Jos", speaker: "patient" },
  { ...SUR, id: "sur-04", levels: [400, 600], difficulty: "core", ward: "Surgical outpatient clinic", diagnosis: "Right indirect inguinoscrotal hernia, reducible", patient: "38, male, Igbo carpenter in Enugu", speaker: "patient" },
  { ...SUR, id: "sur-05", levels: [400, 600], difficulty: "core", ward: "Surgical emergency", diagnosis: "Adhesive small bowel obstruction after previous laparotomy", patient: "45, female, Efik caterer in Calabar", speaker: "patient" },
  { ...SUR, id: "sur-06", levels: [600], difficulty: "final", ward: "Surgical emergency", diagnosis: "Typhoid ileal perforation with generalised peritonitis", patient: "19, male, Hausa apprentice mechanic in Zaria", speaker: "patient" },
  { ...SUR, id: "sur-07", levels: [600], difficulty: "final", ward: "Surgical ward", diagnosis: "Obstructive jaundice from carcinoma of the head of the pancreas", patient: "64, male, Urhobo retired civil servant in Warri", speaker: "patient" },
  { ...SUR, id: "sur-08", levels: [400, 600], difficulty: "core", ward: "Surgical outpatient clinic", diagnosis: "Chronic osteomyelitis of the left tibia with a discharging sinus", patient: "16, male, Igala secondary school student in Lokoja, history from patient with his mother present", speaker: "patient" },
  { ...SUR, id: "sur-09", levels: [600], difficulty: "final", ward: "Surgical ward", diagnosis: "Carcinoma of the rectum", patient: "52, male, Yoruba bank security guard in Abeokuta", speaker: "patient" },
  { ...SUR, id: "sur-10", levels: [400, 600], difficulty: "core", ward: "Surgical emergency", diagnosis: "Acute appendicitis", patient: "24, female, Ibibio NYSC corps member in Uyo", speaker: "patient" },
  { ...SUR, id: "sur-11", levels: [600], difficulty: "final", ward: "Surgical emergency", diagnosis: "Moderate traumatic brain injury (GCS 10) with an acute extradural haematoma after a motorcycle (okada) crash", patient: "29, male, Hausa okada rider in Kaduna; history from his elder brother", speaker: "brother" },

  // Paediatrics (history from the mother unless stated)
  { ...PAED, id: "paed-01", difficulty: "core", ward: "Children's emergency room (CHER)", diagnosis: "Severe falciparum malaria with severe anaemia and heart failure", patient: "3-year-old boy, Yoruba family in Osogbo", speaker: "mother" },
  { ...PAED, id: "paed-02", difficulty: "core", ward: "Children's emergency room (CHER)", diagnosis: "Sickle cell anaemia in vaso-occlusive crisis (hand-foot syndrome is past; now long bone pain) with fever", patient: "7-year-old girl, Igbo family in Owerri", speaker: "mother" },
  { ...PAED, id: "paed-03", difficulty: "core", ward: "Paediatric ward", diagnosis: "Severe acute malnutrition, oedematous (kwashiorkor)", patient: "2-year-old boy, Hausa family in a village near Sokoto, recently weaned onto pap", speaker: "mother" },
  { ...PAED, id: "paed-04", difficulty: "core", ward: "Special care baby unit (SCBU)", diagnosis: "Neonatal jaundice from G6PD deficiency triggered by naphthalene (camphor) in stored clothes, needing exchange blood transfusion", patient: "5-day-old term baby boy, Yoruba family in Ibadan", speaker: "mother" },
  { ...PAED, id: "paed-05", difficulty: "core", ward: "Paediatric ward", diagnosis: "Idiopathic (steroid-sensitive) nephrotic syndrome, first episode", patient: "5-year-old boy, Igbo family in Nsukka", speaker: "mother" },
  { ...PAED, id: "paed-06", difficulty: "core", ward: "Children's emergency room (CHER)", diagnosis: "Severe bronchopneumonia with hypoxaemia", patient: "10-month-old girl, Ijaw family in Port Harcourt", speaker: "mother" },
  { ...PAED, id: "paed-07", difficulty: "final", ward: "Children's emergency room (CHER)", diagnosis: "Acute bacterial meningitis (likely pneumococcal), incompletely immunised child", patient: "14-month-old boy, Fulani family in Maiduguri", speaker: "mother" },
  { ...PAED, id: "paed-08", difficulty: "core", ward: "Children's emergency room (CHER)", diagnosis: "Acute watery diarrhoea with severe dehydration", patient: "18-month-old girl, Nupe family in Bida", speaker: "mother" },
  { ...PAED, id: "paed-09", difficulty: "final", ward: "Paediatric cardiology clinic", diagnosis: "Large ventricular septal defect with congestive heart failure and failure to thrive", patient: "6-month-old girl, Yoruba family in Abeokuta", speaker: "mother" },
  { ...PAED, id: "paed-10", difficulty: "final", ward: "Special care baby unit (SCBU)", diagnosis: "Late-onset neonatal sepsis after home delivery with unhygienic cord care", patient: "9-day-old baby girl, Tiv family in Gboko", speaker: "mother" },
  { ...PAED, id: "paed-11", difficulty: "core", ward: "Paediatric ward", diagnosis: "Acute post-streptococcal glomerulonephritis with hypertension", patient: "9-year-old boy, Edo family in Auchi, sore throat 2 weeks earlier", speaker: "mother" },

  // Obstetrics and gynaecology
  { ...OBG, id: "obg-01", difficulty: "core", ward: "Labour ward", diagnosis: "Pre-eclampsia with severe features at 34 weeks", patient: "21, female, primigravida, Hausa, in Katsina", speaker: "patient" },
  { ...OBG, id: "obg-02", difficulty: "core", ward: "Gynaecology clinic", diagnosis: "Symptomatic uterine fibroids (menorrhagia, pressure symptoms) in a nulliparous woman wanting children", patient: "36, female, Yoruba banker in Lagos", speaker: "patient" },
  { ...OBG, id: "obg-03", difficulty: "core", ward: "Gynaecology emergency", diagnosis: "Ruptured right tubal ectopic pregnancy with haemoperitoneum", patient: "28, female, Igbo nurse aide in Awka", speaker: "patient" },
  { ...OBG, id: "obg-04", difficulty: "core", ward: "Labour ward", diagnosis: "Major placenta praevia presenting with painless antepartum haemorrhage at 33 weeks", patient: "33, female, para 3, Efik, in Calabar", speaker: "patient" },
  { ...OBG, id: "obg-05", difficulty: "final", ward: "Labour ward", diagnosis: "Primary postpartum haemorrhage from uterine atony after a prolonged labour, grand multipara; history from husband while she is resuscitated", patient: "38, female, para 6, Hausa, in Bauchi", speaker: "husband" },
  { ...OBG, id: "obg-06", difficulty: "core", ward: "Gynaecology clinic", diagnosis: "Secondary infertility from tubal disease after a septic induced abortion", patient: "31, female, Urhobo hairdresser in Sapele", speaker: "patient" },
  { ...OBG, id: "obg-07", difficulty: "final", ward: "Gynaecology ward", diagnosis: "Carcinoma of the cervix, FIGO stage IIIB", patient: "54, female, para 7, Tiv farmer in Benue", speaker: "patient" },
  { ...OBG, id: "obg-08", difficulty: "core", ward: "Antenatal clinic", diagnosis: "Moderate iron-deficiency anaemia in pregnancy at 30 weeks with malaria", patient: "26, female, G3P2, Nupe, in Minna", speaker: "patient" },
  { ...OBG, id: "obg-09", difficulty: "final", ward: "Gynaecology ward", diagnosis: "Advanced epithelial ovarian cancer with ascites", patient: "58, female, postmenopausal, Igbo retired teacher in Umuahia", speaker: "patient" },
  { ...OBG, id: "obg-10", difficulty: "core", ward: "Gynaecology emergency", diagnosis: "Septic incomplete abortion after an unsafe termination", patient: "19, female, single, Yoruba undergraduate in Ile-Ife", speaker: "patient" },
  { ...OBG, id: "obg-11", difficulty: "final", ward: "Gynaecology clinic", diagnosis: "Vesicovaginal fistula after prolonged obstructed labour with a stillbirth", patient: "20, female, Hausa, married at 15, from a village near Zamfara", speaker: "patient" },
];
