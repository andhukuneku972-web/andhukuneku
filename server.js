require("dotenv").config();

const express = require("express");
const Database = require("better-sqlite3");
const OpenAI = require("openai");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const DB_FILE = path.join(__dirname, "college.db");
const FAQ_JSON_FILE = path.join(__dirname, "data", "faqs.json");

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "about", "available", "be", "can", "college",
  "do", "does", "for", "from", "give", "have", "how", "i", "in", "info",
  "information", "is", "it", "me", "my", "of", "on", "or", "please",
  "raghu", "tell", "the", "there", "this", "to", "what", "whats", "where",
  "which", "who", "with", "you", "your"
]);

const FALLBACK_ANSWER =
  "I don't have verified information for that question in my FAQ database yet. " +
  "You can ask about Raghu Engineering College's overview, establishment year, address, " +
  "vision & mission, leadership (chairman/principal), accreditation (NAAC/NBA/AICTE/JNTU-GV), " +
  "EAPCET code, admissions (B.Tech/ECET/M.Tech), fees, scholarships, courses, faculty, " +
  "facilities, Wi-Fi, library & timings, college & exam timings, hostels, cafeteria, " +
  "bus transport, medical/ATM, placements & recruiters, CRT training, R&D/innovation, " +
  "anti-ragging, grievance cells, clubs, sports, NCC/NSS, website, email, or phone numbers. " +
  "For anything else, contact +91 9515127092, +91 9885766942, 08922 248001, or info@raghuenggcollege.in.";

// Initialize SQLite database and keep it synced with data/faqs.json.
const db = new Database(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS faqs (
    id INTEGER PRIMARY KEY,
    keywords TEXT NOT NULL,
    answer TEXT NOT NULL
  )
`);

function syncFaqsFromJson() {
  if (!fs.existsSync(FAQ_JSON_FILE)) {
    return;
  }

  const raw = fs.readFileSync(FAQ_JSON_FILE, "utf8").trim();
  if (!raw) return;

  const items = JSON.parse(raw);
  const existingRows = db.prepare("SELECT id, keywords FROM faqs").all();
  const byFirstKeyword = new Map();
  for (const row of existingRows) {
    try {
      const kws = JSON.parse(row.keywords);
      if (Array.isArray(kws) && kws.length > 0) {
        byFirstKeyword.set(String(kws[0]).trim().toLowerCase(), row.id);
      }
    } catch {
      // Ignore malformed rows
    }
  }

  const insert = db.prepare("INSERT INTO faqs (keywords, answer) VALUES (?, ?)");
  const update = db.prepare("UPDATE faqs SET keywords = ?, answer = ? WHERE id = ?");

  const syncAll = db.transaction((rows) => {
    for (const row of rows) {
      if (!Array.isArray(row.keywords) || row.keywords.length === 0 || typeof row.answer !== "string") {
        continue;
      }
      const key = String(row.keywords[0]).trim().toLowerCase();
      const kwJson = JSON.stringify(row.keywords);
      if (byFirstKeyword.has(key)) {
        update.run(kwJson, row.answer, byFirstKeyword.get(key));
      } else {
        const info = insert.run(kwJson, row.answer);
        byFirstKeyword.set(key, Number(info.lastInsertRowid));
      }
    }
  });
  syncAll(items);
}

syncFaqsFromJson();

// Optional OpenAI client: only enabled when a real API key is provided in .env.
const rawApiKey = String(process.env.OPENAI_API_KEY || "").trim();
const aiEnabled = /^sk-/.test(rawApiKey);
const openai = aiEnabled ? new OpenAI({ apiKey: rawApiKey }) : null;

function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/b\.?\s*tech/g, "btech")
    .replace(/m\.?\s*tech/g, "mtech")
    .replace(/wi-?fi/g, "wifi")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stemWord(word) {
  if (word.length > 4 && word.endsWith("ies")) {
    return word.slice(0, -3) + "y";
  }
  if (word.length > 4 && word.endsWith("es")) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
}

function tokenize(text) {
  return normalizeText(text)
    .split(" ")
    .filter((word) => word && !STOP_WORDS.has(word))
    .map(stemWord);
}

function getAllFaqs() {
  const rows = db.prepare("SELECT id, keywords, answer FROM faqs ORDER BY id").all();
  return rows.map((row) => ({
    id: row.id,
    keywords: JSON.parse(row.keywords),
    answer: row.answer
  }));
}

function matchCourtesy(normalized) {
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)\b/.test(normalized)) {
    return (
      "Hello! Ask me about Raghu Engineering College admissions, tuition fees, " +
      "courses, hostels, facilities, library, placements, scholarships, or contact info."
    );
  }
  if (/^(thanks|thank you|thx|ty)\b/.test(normalized)) {
    return "You're welcome! Let me know if you have any other questions about the college.";
  }
  if (/^(bye|goodbye|see you)\b/.test(normalized)) {
    return "Goodbye! Feel free to come back whenever you have another question.";
  }
  return null;
}

const GENERIC_MODIFIERS = new Set([
  "timing", "hour", "open", "close", "schedule", "fee", "charge",
  "facility", "detail", "statistic", "overview", "procedure", "activity",
  "course", "program", "event", "number", "phone"
]);

const SPECIFIC_INTENTS = [
  "timing", "hour", "open", "close", "schedule", "deadline",
  "established", "founded", "started", "history",
  "principal", "chairman", "secretary", "director", "hod", "dean", "founder",
  "vision", "mission", "naac", "nba", "aicte", "accreditation", "affiliation",
  "email", "website", "syllabus", "exam", "bus", "transport",
  "canteen", "cafeteria", "medical", "atm", "bank", "wifi",
  "ragging", "grievance", "research", "incubation", "recruiter", "code"
];

function matchSpecificIntentMissing(questionTokens, faq) {
  const kwText = normalizeText(faq.keywords.join(" "));
  const kwTokens = new Set(kwText.split(" ").map(stemWord));
  const faqText = normalizeText(`${faq.keywords.join(" ")} ${faq.answer}`);
  const faqTokens = new Set(faqText.split(" ").map(stemWord));
  const hasScheduleInfo =
    kwTokens.has("timing") || kwTokens.has("hour") || kwTokens.has("open") || kwTokens.has("close") ||
    /\b\d{1,2}\s*(am|pm)\b/.test(faqText);

  for (const intent of SPECIFIC_INTENTS) {
    if (!questionTokens.has(intent)) continue;

    if (intent === "timing" || intent === "hour" || intent === "open" || intent === "close") {
      if (!hasScheduleInfo) return true;
      continue;
    }
    if (intent === "canteen" || intent === "cafeteria") {
      if (!faqTokens.has("canteen") && !faqTokens.has("cafeteria")) return true;
      continue;
    }
    if (intent === "established" || intent === "founded" || intent === "started") {
      if (!faqTokens.has("established") && !faqTokens.has("founded") && !faqTokens.has("started")) return true;
      continue;
    }
    if (!faqTokens.has(intent)) {
      return true;
    }
  }

  // If the question asks about a specific year (2001-2029), only match FAQs mentioning that year.
  for (const token of questionTokens) {
    if (/^20\d{2}$/.test(token) && !faqTokens.has(token)) {
      return true;
    }
  }

  return false;
}

function findBestFaq(question, faqs) {
  const normalizedQuestion = normalizeText(question);
  const questionTokens = new Set(tokenize(question));

  if (!normalizedQuestion) {
    return null;
  }

  // Handle "where is raghu college / campus / it located?" where stop words strip the query down.
  const isCollegeLocationQuery =
    /\bwhere\s+is\b/.test(normalizedQuestion) &&
    (questionTokens.size === 0 || (questionTokens.size === 1 && (questionTokens.has("located") || questionTokens.has("campus") || questionTokens.has("engineering"))));
  if (isCollegeLocationQuery) {
    const locationFaq = faqs.find((f) =>
      f.keywords.some((k) => normalizeText(k).includes("location") || normalizeText(k).includes("address"))
    );
    if (locationFaq) {
      return { faq: locationFaq, score: 20 };
    }
  }

  let bestFaq = null;
  let bestScore = 0;

  for (const faq of faqs) {
    if (matchSpecificIntentMissing(questionTokens, faq)) {
      continue;
    }

    let faqScore = 0;

    for (const rawKeyword of faq.keywords) {
      const keyword = normalizeText(rawKeyword);
      if (!keyword) continue;

      const keywordWords = keyword.split(" ").filter(Boolean);
      // Do not let the bare college name match unrelated specific questions.
      const isCollegeNameOnly =
        keyword === "raghu engineering college" &&
        questionTokens.size > 0 &&
        !(questionTokens.size === 1 && questionTokens.has("engineering"));
      if (isCollegeNameOnly) {
        continue;
      }

      const phrasePattern = new RegExp(`\\b${keyword.replace(/\s+/g, "\\s+")}\\b`);
      const stemmedKeyword = keywordWords.map(stemWord).join(" ");
      const stemmedPattern = new RegExp(`\\b${stemmedKeyword.replace(/\s+/g, "\\s+")}\\b`);

      // Prefer exact/stemmed multi-word phrase matches over single-word overlaps.
      if (phrasePattern.test(normalizedQuestion) || stemmedPattern.test(normalizedQuestion)) {
        const specificityBonus = keywordWords.length * 10 + keyword.length * 0.1;
        faqScore = Math.max(faqScore, specificityBonus);
        continue;
      }

      // Check significant token overlap for paraphrased queries.
      const significantKwTokens = tokenize(rawKeyword);
      if (significantKwTokens.length === 0) continue;

      let matched = 0;
      for (const token of significantKwTokens) {
        if (questionTokens.has(token)) {
          matched += 1;
        }
      }

      if (matched > 0) {
        const ratio = matched / significantKwTokens.length;
        const matchedNonGeneric = significantKwTokens.some(
          (token) => questionTokens.has(token) && !GENERIC_MODIFIERS.has(token)
        );
        // Require a real subject match (not just a generic word like "timings" or "fee").
        if (matchedNonGeneric && (significantKwTokens.length === 1 || ratio >= 0.5)) {
          const tokenScore = matched * 6 + ratio * 3;
          faqScore = Math.max(faqScore, tokenScore);
        }
      }
    }

    if (faqScore > bestScore) {
      bestScore = faqScore;
      bestFaq = faq;
    }
  }

  return bestScore >= 6 ? { faq: bestFaq, score: bestScore } : null;
}

async function askOpenAI(question, faqs) {
  if (!openai) return null;

  const faqContext = JSON.stringify(
    faqs.map(({ keywords, answer }) => ({ keywords, answer })),
    null,
    2
  );

  const result = await openai.responses.create({
    model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
    instructions:
      "Answer questions about Raghu Engineering College using only the supplied FAQ data. " +
      "Do not invent facts, dates, timings, fees, faculty details, or placement results. " +
      "If the answer is not in the FAQ data, say so clearly and suggest contacting the college. " +
      "Keep answers brief and clear.",
    input: `Student question: ${question}\n\nCollege FAQ information:\n${faqContext}`
  });

  return result.output_text || null;
}

async function getAnswer(question) {
  const normalized = normalizeText(question);
  const courtesy = matchCourtesy(normalized);
  if (courtesy) {
    return { answer: courtesy, source: "courtesy" };
  }

  const faqs = getAllFaqs();
  const match = findBestFaq(question, faqs);
  if (match) {
    return {
      answer: match.faq.answer,
      source: "faq",
      faqId: match.faq.id
    };
  }

  if (aiEnabled) {
    try {
      const aiAnswer = await askOpenAI(question, faqs);
      if (aiAnswer) {
        return { answer: aiAnswer, source: "openai" };
      }
    } catch (error) {
      console.error("OpenAI fallback failed:", error.message);
    }
  }

  return { answer: FALLBACK_ANSWER, source: "fallback" };
}

app.use(express.json());

// Serve only the frontend assets (avoid exposing .env, server.js, or college.db).
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/index.html", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/style.css", (req, res) => res.sendFile(path.join(__dirname, "style.css")));
app.get("/script.js", (req, res) => res.sendFile(path.join(__dirname, "script.js")));

app.get("/api/health", (req, res) => {
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM faqs").get();
  res.json({ status: "ok", faqCount: count, aiEnabled });
});

app.post("/api/chat", async (req, res) => {
  try {
    const question = String(req.body?.question || "").trim();
    if (!question) {
      return res.status(400).json({ error: "Please type a question." });
    }

    const result = await getAnswer(question);
    res.json(result);
  } catch (error) {
    console.error("POST /api/chat error:", error);
    res.status(500).json({ error: "Something went wrong on the server." });
  }
});

// Keep compatibility with the previous GET endpoint.
app.get("/api/ask", async (req, res) => {
  try {
    const question = String(req.query.question || "").trim();
    if (!question) {
      return res.status(400).json({ error: "Please type a question.", answer: "Please type a question." });
    }

    const result = await getAnswer(question);
    res.json(result);
  } catch (error) {
    console.error("GET /api/ask error:", error);
    res.status(500).json({ error: "Something went wrong on the server." });
  }
});

app.get("/api/faqs", (req, res) => {
  try {
    res.json(getAllFaqs());
  } catch (error) {
    console.error("GET /api/faqs error:", error);
    res.status(500).json({ error: "Could not load FAQs." });
  }
});

app.post("/api/faqs", (req, res) => {
  try {
    const rawKeywords = req.body?.keywords;
    const answer = String(req.body?.answer || "").trim();
    const keywords = Array.isArray(rawKeywords)
      ? rawKeywords.map((k) => String(k).trim()).filter(Boolean)
      : String(rawKeywords || "")
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean);

    if (keywords.length === 0 || !answer) {
      return res.status(400).json({
        error: "Both keywords (non-empty array or comma-separated string) and answer are required."
      });
    }

    const info = db
      .prepare("INSERT INTO faqs (keywords, answer) VALUES (?, ?)")
      .run(JSON.stringify(keywords), answer);

    res.status(201).json({
      id: Number(info.lastInsertRowid),
      keywords,
      answer
    });
  } catch (error) {
    console.error("POST /api/faqs error:", error);
    res.status(500).json({ error: "Could not save FAQ." });
  }
});

app.listen(PORT, () => {
  console.log(`College FAQ Chatbot running at http://localhost:${PORT}`);
  console.log(
    aiEnabled
      ? "OpenAI fallback: enabled"
      : "OpenAI fallback: disabled (running on local SQLite FAQ database)"
  );
});
