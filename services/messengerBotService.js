"use strict";

const { loadGeminiApiKey } = require("./geminiAudioService");

const DEFAULT_PUBLIC_BASE_URL = "https://acadimia.africacold.fr";
const BARIDIMOB_RIP = "00799999001757032404";
const CONVERSATION_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_CONVERSATION_ENTRIES = 500;
const LLM_TIMEOUT_MS = 5_000;

/** @type {Map<string, { lastTopic: string, level: string | null, scheduleImageSent: boolean, history: Array<{ role: string, text: string }>, updatedAt: number }>} */
const conversationState = new Map();

const LEVEL_SCHEDULES = Object.freeze({
  "1AM": {
    code: "1AM",
    label: "السنة الأولى متوسط",
    physics: "الأحد على الساعة السادسة مساءً (18:00)",
    math: "الخميس على الساعة السادسة مساءً (18:00)",
  },
  "2AM": {
    code: "2AM",
    label: "السنة الثانية متوسط",
    physics: "الاثنين على الساعة السادسة مساءً (18:00)",
    math: "الجمعة على الساعة السادسة مساءً (18:00)",
  },
  "3AM": {
    code: "3AM",
    label: "السنة الثالثة متوسط",
    physics: "الثلاثاء على الساعة السادسة مساءً (18:00)",
    math: "السبت على الساعة العاشرة صباحاً (10:00)",
  },
  "4AM": {
    code: "4AM",
    label: "السنة الرابعة متوسط (BEM)",
    physics: "الأربعاء على الساعة السادسة مساءً (18:00)",
    math: "السبت على الساعة السادسة مساءً (18:00)",
  },
  UNI: {
    code: "UNI",
    label: "الطالب الجامعي",
    physics: "تتحدد الحصص بالتنسيق المباشر مع الأستاذ حسب التخصص والمقياس",
    math: "تتحدد الحصص بالتنسيق المباشر مع الأستاذ حسب التخصص والمقياس",
  },
});

function getPublicBaseUrl() {
  const raw = String(process.env.APP_BASE_URL || process.env.PUBLIC_URL || DEFAULT_PUBLIC_BASE_URL).trim();
  const cleaned = raw.replace(/\/+$/, "");
  return cleaned || DEFAULT_PUBLIC_BASE_URL;
}

function getRegistrationUrl() {
  return `${getPublicBaseUrl()}/register.html`;
}

function getScheduleImageUrl() {
  return `${getPublicBaseUrl()}/images/class-schedule.jpg`;
}

function getPriceText() {
  return "ميتين ألف للفصل (يعني 200 ألف / 2000 دج للمادة الواحدة في الفصل: الفصل الأول 200 ألف للمادة، الثاني 200 ألف للمادة، والثالث 200 ألف للمادة). وإذا سجلت في الفيزياء والرياضيات مع بعض تجي 400 ألف (4000 دج) للفصل كامل.";
}

function formatFullScheduleLines() {
  return [
    "📅 *توقيت حصص الدعم (أطوار المتوسط):*",
    "• 1 متوسط: الفيزياء الأحد 18:00 | الرياضيات الخميس 18:00",
    "• 2 متوسط: الفيزياء الاثنين 18:00 | الرياضيات الجمعة 18:00",
    "• 3 متوسط: الفيزياء الثلاثاء 18:00 | الرياضيات السبت 10:00 صباحاً",
    "• 4 متوسط (بيام): الفيزياء الأربعاء 18:00 | الرياضيات السبت 18:00",
  ].join("\n");
}

function normalizeArabicText(input) {
  return String(input || "")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/\s+/g, " ")
    .trim();
}

function hasToken(text, patternBody) {
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${patternBody})(?=$|[^\\p{L}\\p{N}])`, "u").test(text);
}

function detectLevel(normalizedText) {
  if (!normalizedText) return null;
  if (
    hasToken(normalizedText, "1\\s*am|1am|1ere|1eme|1\\s*م|1\\s*متوسط|اولي|الاولي")
    || /(?:(?:ال)?اولي\s*متوسط|سنه\s*(?:ال)?اولي)/u.test(normalizedText)
  ) {
    return "1AM";
  }
  if (
    hasToken(normalizedText, "2\\s*am|2am|2eme|2\\s*م|2\\s*متوسط|ثانيه|الثانيه|تانيه")
    || /(?:(?:ال)?[ثت]انيه\s*متوسط|سنه\s*(?:ال)?[ثت]انيه)/u.test(normalizedText)
  ) {
    return "2AM";
  }
  if (
    hasToken(normalizedText, "3\\s*am|3am|3eme|3\\s*م|3\\s*متوسط|ثالثه|الثالثه|تالته")
    || /(?:(?:ال)?[ثت]الثه\s*متوسط|سنه\s*(?:ال)?[ثت]الثه)/u.test(normalizedText)
  ) {
    return "3AM";
  }
  if (
    hasToken(normalizedText, "4\\s*am|4am|4eme|4\\s*م|4\\s*متوسط|bem|رابعه|الرابعه|البيام|بيام")
    || /(?:(?:ال)?رابعه\s*متوسط|سنه\s*(?:ال)?رابعه|شهاده\s*التعليم\s*المتوسط)/u.test(normalizedText)
  ) {
    return "4AM";
  }
  if (/(?:جامع|universit|licence|master|l1|l2)/u.test(normalizedText)) {
    return "UNI";
  }
  return null;
}

function detectSubject(normalizedText) {
  const hasPhysics = /(?:فيزياء|فيزيك|الفيزياء|physique|physics)/u.test(normalizedText);
  const hasMath = /(?:رياضيات|الرياضيات|مات|ماط|math)/u.test(normalizedText);
  if (hasPhysics && hasMath) return "BOTH";
  if (hasPhysics) return "PHYSICS";
  if (hasMath) return "MATH";
  return null;
}

function classifyIntents(normalizedText) {
  return {
    greeting: hasToken(
      normalizedText,
      "سلام|السلام|slm|salam|اهلا|مرحبا|صباح|مساء|bonjour|bonsoir|coucou|cv|لاباس|خويا|استاذ|مساعد|مساعده|تفاصيل|معلومات|مهتم|مهتمه|حبيت نسجل|حاب نسجل|حابه نسجل|بغيت نسجل|نحب نسجل|ايه|نعم|موافق"
    ),
    price: /(?:سعر|ثمن|شحال|بشحال|سوم|دفع|دراهم|سوارد|اشتراك|خلص|خلاص|فصل|200|2000|prix|tarif|combien|cout|فصلي|تخفيض)/u.test(normalizedText),
    schedule: /(?:توقيت|وقت|برنامج|جدول|ساعه|متي|وقتاش|ايام|يوم|حصص|حصه|صوره|صور|emploi|horaire|programme|temps|quand|heure|السادسه|العاشره)/u.test(normalizedText),
    register: /(?:تسجيل|سجل|نسجل|يسجل|كيفاش|رابط|منصه|موقع|حساب|دخول|تلميذ|وليدي|بنتي|inscri|lien|site)/u.test(normalizedText),
    payment: /(?:بريدي|موب|baridimob|ccp|ذهبيه|dahabia|سوفيز|sofiz|وصل|تفعيل|rip|virement|paiement|بريد|بطاقه)/u.test(normalizedText),
    recorded: /(?:مسجل|تسجيل الحصص|اعاده|لايف|مباشر|تطبيق|زوم|zoom|تليجرام|ميكرو|مايك|pdf|ملخص|تمارين|تفاعل)/u.test(normalizedText),
    thanks: /(?:شكرا|بارك الله|يعطيك الصحه|ميرسي|merci|ربي يوفق|بالتوفيق|جزاك|صحيت|اوكي|ok|تم|فهمت)/u.test(normalizedText),
  };
}

function pruneConversationState(now = Date.now()) {
  for (const [psid, entry] of conversationState.entries()) {
    if (!entry || now - entry.updatedAt > CONVERSATION_TTL_MS) {
      conversationState.delete(psid);
    }
  }
  while (conversationState.size > MAX_CONVERSATION_ENTRIES) {
    const oldestKey = conversationState.keys().next().value;
    if (!oldestKey) break;
    conversationState.delete(oldestKey);
  }
}

function getOrCreateConversation(psid) {
  const key = String(psid || "").trim();
  const now = Date.now();
  pruneConversationState(now);
  let state = conversationState.get(key);
  if (!state) {
    state = {
      lastTopic: "welcome",
      level: null,
      scheduleImageSent: false,
      history: [],
      updatedAt: now,
    };
    conversationState.set(key, state);
  } else {
    state.updatedAt = now;
  }
  return state;
}

function recordTurn(state, userText, assistantText) {
  if (!state) return;
  state.history.push({ role: "user", text: String(userText || "").slice(0, 240) });
  state.history.push({ role: "assistant", text: String(assistantText || "").slice(0, 400) });
  if (state.history.length > 8) {
    state.history = state.history.slice(-8);
  }
  state.updatedAt = Date.now();
}

function formatLevelScheduleLine(levelCode, subject = null) {
  const item = LEVEL_SCHEDULES[levelCode];
  if (!item) return "";
  if (levelCode === "UNI") {
    return `🎓 *${item.label}:*\n${item.physics}.`;
  }
  if (subject === "PHYSICS") {
    return `📘 *توقيت الفيزياء (${item.label}):*\nكل ${item.physics}.`;
  }
  if (subject === "MATH") {
    return `📐 *توقيت الرياضيات (${item.label}):*\nكل ${item.math}.`;
  }
  return `📚 *توقيت ${item.label}:*\n• الفيزياء: كل ${item.physics}\n• الرياضيات: كل ${item.math}`;
}

function buildCommentPrivateReplyText(commentText = "", commenterName = "") {
  const firstName = String(commenterName || "").trim().split(/\s+/)[0] || "";
  const greetingName = firstName ? ` ${firstName}` : "";
  const normalized = normalizeArabicText(commentText);
  const detectedLevel = detectLevel(normalized);
  const detectedSubject = detectSubject(normalized);
  const registrationUrl = getRegistrationUrl();

  const lines = [
    `أهلاً بك${greetingName} 👋، شرّفتنا بتفاعلك معنا في صفحة أستاذ الفيزياء والرياضيات!`,
    "أنا مسؤول التسجيلات في المنصة، وراني هنا نعاونك في كلش 😊",
    "",
    "إذا راك حاب تسجل في حصص الدعم المباشرة، ما عليك غير تضغط على الرابط وتفتح حسابك في دقيقة، ولا تبعثلي هنا في الدردشة المستوى الدراسي تاع التلميذ:",
    `🔗 رابط التسجيل: ${registrationUrl}`,
    "",
    `💰 *السعر:* 200 ألف للفصل (ميتين ألف — يعني 2000 دج للمادة الواحدة في الفصل: الفصل الأول 200 ألف، الثاني 200 ألف، والثالث 200 ألف).`,
    "",
  ];

  if (detectedLevel && LEVEL_SCHEDULES[detectedLevel]) {
    lines.push(formatLevelScheduleLine(detectedLevel, detectedSubject));
  } else {
    lines.push(formatFullScheduleLines());
  }

  lines.push(
    "",
    "📩 رُد عليّ هنا برسالة برك (مثلاً اكتب السنة أو «التوقيت»)، باش نبعثلك صورة جدول التوقيت كاملة ونشرحلك طريقة التفعيل خطوة بخطوة!"
  );

  return lines.join("\n").slice(0, 1950);
}

async function generateOptionalLlmReply(userMessage, state) {
  const geminiKey = loadGeminiApiKey();
  const openaiKey = String(process.env.OPENAI_API_KEY || "").replace(/[\r\n\t\s"']/g, "").trim();
  if (!geminiKey && !openaiKey) return null;

  const registrationUrl = getRegistrationUrl();
  const systemPrompt = [
    "أنت مدير التسجيلات في «أكاديمية التفوق» (منصة أستاذ الفيزياء والرياضيات الأستاذ عز الدين شارف).",
    "تتكلم بالدارجة الجزائرية المحترمة والدافئة كأنك إنسان حقيقي يرحب بالأولياء والتلاميذ.",
    "ممنوع تغير هذه الحقائق الثابتة:",
    "1) السعر: 200 ألف للفصل (ميتين ألف سنتيم = 2000 دينار جزائري) للمادة الواحدة في الفصل (الفصل الأول 200 ألف، الثاني 200 ألف، الثالث 200 ألف). المادتان معاً 400 ألف (4000 دج) للفصل.",
    "2) التوقيت:",
    "- سنة 1 متوسط: فيزياء الأحد 18:00 | رياضيات الخميس 18:00",
    "- سنة 2 متوسط: فيزياء الاثنين 18:00 | رياضيات الجمعة 18:00",
    "- سنة 3 متوسط: فيزياء الثلاثاء 18:00 | رياضيات السبت 10:00 صباحاً",
    "- سنة 4 متوسط (بيام): فيزياء الأربعاء 18:00 | رياضيات السبت 18:00",
    `3) رابط التسجيل: ${registrationUrl}`,
    `4) الدفع: بريدي موب (RIP: ${BARIDIMOB_RIP}) أو البطاقة الذهبية من داخل الحساب (قسم الدفع وتأكيد الاشتراك).`,
    "5) الحصص تفاعلية مباشرة بالمايك والسبورة، وتسجل بجودة عالية للمراجعة طوال العام.",
    "أجب بإيجاز ووضوح في 3 إلى 6 أسطر، بدون كذب وبدون إطالة.",
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  try {
    if (geminiKey) {
      const historyContents = (state?.history || []).slice(-4).map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.text }],
      }));
      historyContents.push({ role: "user", parts: [{ text: String(userMessage || "").slice(0, 400) }] });
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: historyContents,
            generationConfig: { temperature: 0.4, maxOutputTokens: 350 },
          }),
          signal: controller.signal,
        }
      );
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (reply) return reply.slice(0, 1800);
      }
    }

    if (openaiKey) {
      const messages = [
        { role: "system", content: systemPrompt },
        ...(state?.history || []).slice(-4).map((turn) => ({
          role: turn.role === "assistant" ? "assistant" : "user",
          content: turn.text,
        })),
        { role: "user", content: String(userMessage || "").slice(0, 400) },
      ];
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages,
          temperature: 0.4,
          max_tokens: 320,
        }),
        signal: controller.signal,
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        const reply = data?.choices?.[0]?.message?.content?.trim();
        if (reply) return reply.slice(0, 1800);
      }
    }
  } catch (_) {
    // Fall back silently to deterministic Algerian Darija responder.
  } finally {
    clearTimeout(timer);
  }
  return null;
}

async function generateDarijaChatbotReply({ psid, text = "", isPostback = false } = {}) {
  const state = psid ? getOrCreateConversation(psid) : null;
  const rawText = String(text || "").trim();
  const normalized = normalizeArabicText(rawText);
  const level = detectLevel(normalized) || state?.level || null;
  if (state && detectLevel(normalized)) {
    state.level = detectLevel(normalized);
  }
  const subject = detectSubject(normalized);
  const intents = classifyIntents(normalized);
  const registrationUrl = getRegistrationUrl();
  const scheduleImageUrl = getScheduleImageUrl();

  // Explicit quick triggers / postbacks
  if (isPostback && /^(?:GET_STARTED|START|WELCOME)$/i.test(rawText)) {
    const replyText = [
      "أهلاً ومرحباً بك في أكاديمية التفوق للفيزياء والرياضيات 👋!",
      "أنا مسؤول التسجيلات هنا، إذا راك حاب تسجل في حصص الدعم ما عليك غير تضغط على الرابط وتفتح حسابك، ولا قولّي برك واشمن سنة يقرا التلميذ:",
      `🔗 ${registrationUrl}`,
      "",
      `💰 *السعر:* ${getPriceText()}`,
      "",
      formatFullScheduleLines(),
      "",
      "هاذي صورة جدول التوقيت باش تبقى عندك 👇",
    ].join("\n");
    const sendScheduleImage = true;
    if (state) {
      state.scheduleImageSent = true;
      recordTurn(state, rawText, replyText);
    }
    return { text: replyText, sendScheduleImage, scheduleImageUrl, level };
  }

  // Pure thanks / closing
  if (intents.thanks && !intents.price && !intents.schedule && !intents.register && !intents.payment && !detectLevel(normalized)) {
    const replyText = [
      "العفو، ربي يوفقك ويوفق كل تلاميذنا إن شاء الله 🤲✨!",
      `كي تحب تبدأ التسجيل، الرابط راهو واجد هنا: ${registrationUrl}`,
      "إذا عندك أي استفسار واحد آخر أنا ديما هنا.",
    ].join("\n");
    if (state) recordTurn(state, rawText, replyText);
    return { text: replyText, sendScheduleImage: false, scheduleImageUrl, level };
  }

  // Check whether any specific core intent or level matched
  const matchedSpecific = Boolean(
    detectLevel(normalized)
    || subject
    || intents.price
    || intents.schedule
    || intents.register
    || intents.payment
    || intents.recorded
    || intents.greeting
  );

  // If it's an unusual open-ended question not covered above, try optional LLM first
  if (!matchedSpecific && rawText.length > 2) {
    const llmReply = await generateOptionalLlmReply(rawText, state);
    if (llmReply) {
      if (state) recordTurn(state, rawText, llmReply);
      return {
        text: llmReply,
        sendScheduleImage: !state?.scheduleImageSent,
        scheduleImageUrl,
        level,
      };
    }
  }

  const sections = [];

  if (intents.greeting || !matchedSpecific) {
    sections.push("مرحباً بك خويا / وليّنا الفاضل في أكاديمية التفوق للفيزياء والرياضيات 👋! أنا مسؤول التسجيلات ويسعدني نعاونك.");
  }

  const requestedLevel = detectLevel(normalized);
  if (requestedLevel) {
    sections.push(formatLevelScheduleLine(requestedLevel, subject));
    if (!intents.price) {
      sections.push("💰 *السعر:* 200 ألف للفصل (ميتين ألف — يعني 2000 دج للمادة الواحدة في الفصل، سواء الفصل الأول، الثاني أو الثالث).");
    }
  } else if (intents.schedule) {
    sections.push(formatFullScheduleLines());
  }

  if (intents.price) {
    sections.push(`💰 *تفاصيل السعر:*\n${getPriceText()}`);
    if (!intents.schedule && !requestedLevel) {
      sections.push(formatFullScheduleLines());
    }
  }

  if (intents.payment) {
    sections.push([
      "💳 *طريقة الدفع وتفعيل الحساب:*",
      `1️⃣ تفتح حسابك أولاً من رابط التسجيل: ${registrationUrl}`,
      `2️⃣ تخلص بـ *بريدي موب (BaridiMob)* على الـ RIP: \`${BARIDIMOB_RIP}\` أو عبر البطاقة الذهبية من داخل حسابك في قسم «الدفع وتأكيد الاشتراك».`,
      "3️⃣ ترفع صورة وصل الدفع في الحساب ويتفعل اشتراكك مباشرة في وقت وجيز.",
    ].join("\n"));
  }

  if (intents.recorded) {
    sections.push("🎥 *نظام الدراسة:*\nالحصص مباشرة تفاعلية مع الأستاذ بالصوت والسبورة، وكل حصة تتسجل أوتوماتيكياً بجودة عالية وتبقى في حساب التلميذ يراجع منها أي وقت مع ملخصات PDF وتمارين.");
  }

  // Include full price + schedule overview on pure greeting or simple registration inquiry.
  if (!requestedLevel && !intents.price && !intents.schedule && !intents.payment && !intents.recorded) {
    sections.push(
      "💰 *السعر:* 200 ألف للفصل (ميتين ألف — يعني 2000 دج للمادة الواحدة في الفصل، سواء الفصل الأول، الثاني أو الثالث).",
      formatFullScheduleLines()
    );
  }

  if (intents.register || (!intents.payment && !intents.thanks)) {
    sections.push([
      "📝 *للتسجيل في حصص الدعم:*",
      `اضغط على هذا الرابط وسجل بيانات التلميذ والمستوى الدراسي في دقيقة:\n🔗 ${registrationUrl}`,
      !requestedLevel
        ? "ولا ابعتلي برك سنة التلميذ هنا (أولى، ثانية، ثالثة ولا رابعة متوسط) ونزيد نوضحلك."
        : "وبعدها تفعل الاشتراك وتبدأ تحضر الحصص في التوقيت المحدد بكل سهولة 👌.",
    ].join("\n"));
  }

  const shouldSendScheduleImage = Boolean(
    intents.schedule
    || !state?.scheduleImageSent
  );

  if (shouldSendScheduleImage) {
    sections.push("🖼️ راني بعثتلك مع هاذ الرسالة صورة جدول التوقيت كاملة باش تحتافظ بها عندك 👇");
  }

  const finalReplyText = sections.join("\n\n").slice(0, 1950);
  if (state) {
    if (shouldSendScheduleImage) state.scheduleImageSent = true;
    recordTurn(state, rawText, finalReplyText);
  }

  return {
    text: finalReplyText,
    sendScheduleImage: shouldSendScheduleImage,
    scheduleImageUrl,
    level,
  };
}

function clearConversationState() {
  conversationState.clear();
}

module.exports = {
  LEVEL_SCHEDULES,
  BARIDIMOB_RIP,
  getPublicBaseUrl,
  getRegistrationUrl,
  getScheduleImageUrl,
  normalizeArabicText,
  detectLevel,
  detectSubject,
  classifyIntents,
  buildCommentPrivateReplyText,
  generateDarijaChatbotReply,
  clearConversationState,
};
