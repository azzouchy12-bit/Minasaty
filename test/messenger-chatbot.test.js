"use strict";

const { describe, it, beforeEach, afterEach, after } = require("node:test");
const assert = require("node:assert/strict");

const prismaPath = require.resolve("../lib/prisma");
const originalPrismaModule = require.cache[prismaPath];

const fakePrisma = {
  messengerWebhookEvent: {
    create: async ({ data }) => ({ id: "evt-default", ...data }),
  },
  messengerLink: {
    findFirst: async () => null,
    update: async () => ({}),
    updateMany: async () => ({ count: 0 }),
  },
};

require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const {
  handleMessengerWebhook,
} = require("../services/messengerService");
const {
  buildCommentPrivateReplyText,
  generateDarijaChatbotReply,
  clearConversationState,
  getRegistrationUrl,
  getScheduleImageUrl,
} = require("../services/messengerBotService");

describe("Messenger Algerian Darija registration chatbot & comment DM", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearConversationState();
    fakePrisma.messengerWebhookEvent.create = async ({ data }) => ({ id: "evt-default", ...data });
    fakePrisma.messengerLink.findFirst = async () => null;
    fakePrisma.messengerLink.update = async () => ({});
    fakePrisma.messengerLink.updateMany = async () => ({ count: 0 });
    process.env.META_PAGE_ID = "102191728284856";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    process.env.META_APP_SECRET = "test-app-secret";
    process.env.META_WEBHOOK_VERIFY_TOKEN = "test-verify-token";
    delete process.env.APP_BASE_URL;
    delete process.env.PUBLIC_URL;
    delete process.env.MESSENGER_CHATBOT_ENABLED;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    clearConversationState();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  after(() => {
    delete require.cache[require.resolve("../services/messengerService")];
    if (originalPrismaModule) {
      require.cache[prismaPath] = originalPrismaModule;
    } else {
      delete require.cache[prismaPath];
    }
  });

  it("formats comment private reply in Darija with 200 ألف price, registration link, and schedule", () => {
    const reply = buildCommentPrivateReplyText("بالتوفيق أستاذ شحال السعر؟", "Karim Benali");
    assert.match(reply, /أهلاً بك Karim/);
    assert.match(reply, /200 ألف للفصل/);
    assert.match(reply, /ميتين ألف/);
    assert.match(reply, /2000 دج/);
    assert.match(reply, /https:\/\/acadimia\.africacold\.fr\/register\.html/);
    assert.match(reply, /1 متوسط: الفيزياء الأحد 18:00 \| الرياضيات الخميس 18:00/);
    assert.match(reply, /2 متوسط: الفيزياء الاثنين 18:00 \| الرياضيات الجمعة 18:00/);
    assert.match(reply, /3 متوسط: الفيزياء الثلاثاء 18:00 \| الرياضيات السبت 10:00 صباحاً/);
    assert.match(reply, /4 متوسط \(بيام\): الفيزياء الأربعاء 18:00 \| الرياضيات السبت 18:00/);
  });

  it("handles Arabic Darija greetings and highlights requested middle-school level schedule", async () => {
    const greetingReply = await generateDarijaChatbotReply({
      psid: "psid-greet-1",
      text: "يا خويا السلام عليكم حاب تفاصيل",
    });
    assert.equal(greetingReply.sendScheduleImage, true);
    assert.match(greetingReply.text, /مرحباً بك/);
    assert.match(greetingReply.text, /200 ألف للفصل/);
    assert.match(greetingReply.text, /https:\/\/acadimia\.africacold\.fr\/register\.html/);
    assert.match(greetingReply.text, /توقيت حصص الدعم/);

    const commentReply = buildCommentPrivateReplyText("راني حاب نسجل ولدي في سنة ثالثة متوسط", "Nabil");
    assert.match(commentReply, /السنة الثالثة متوسط/);
    assert.match(commentReply, /الثلاثاء على الساعة السادسة مساءً \(18:00\)/);
    assert.match(commentReply, /السبت على الساعة العاشرة صباحاً \(10:00\)/);

    const chatTurn1 = await generateDarijaChatbotReply({
      psid: "psid-student-4am",
      text: "السلام عليكم عندي بنتي تقرا بيام رابعة متوسط",
    });
    assert.equal(chatTurn1.level, "4AM");
    assert.equal(chatTurn1.sendScheduleImage, true);
    assert.equal(chatTurn1.scheduleImageUrl, getScheduleImageUrl());
    assert.equal(getScheduleImageUrl(), "https://acadimia.africacold.fr/images/class-schedule.jpg");
    assert.equal(getRegistrationUrl(), "https://acadimia.africacold.fr/register.html");
    assert.match(chatTurn1.text, /الأربعاء على الساعة السادسة مساءً \(18:00\)/);
    assert.match(chatTurn1.text, /السبت على الساعة السادسة مساءً \(18:00\)/);
    assert.match(chatTurn1.text, /200 ألف للفصل/);

    // Second turn asking about price should not resend the same schedule image again.
    const chatTurn2 = await generateDarijaChatbotReply({
      psid: "psid-student-4am",
      text: "شحال السعر للفصل الثالث؟",
    });
    assert.equal(chatTurn2.sendScheduleImage, false);
    assert.match(chatTurn2.text, /الفصل الأول 200 ألف للمادة/);
    assert.match(chatTurn2.text, /والثالث 200 ألف للمادة/);

    // Explicit schedule/image request resends the schedule image.
    const chatTurn3 = await generateDarijaChatbotReply({
      psid: "psid-student-4am",
      text: "ابعتلي صورة التوقيت من فضلك",
    });
    assert.equal(chatTurn3.sendScheduleImage, true);
  });

  it("sends exactly one comment Private Reply and skips echoes, page self-comments, and likes/reactions", async () => {
    const seenKeys = new Set();
    fakePrisma.messengerWebhookEvent.create = async ({ data }) => {
      if (seenKeys.has(data.eventKey)) {
        const err = new Error("Unique constraint failed");
        err.code = "P2002";
        throw err;
      }
      seenKeys.add(data.eventKey);
      return { id: "evt-1", ...data };
    };

    const fetchCalls = [];
    global.fetch = async (url, options) => {
      fetchCalls.push({
        url,
        body: JSON.parse(options.body),
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ recipient_id: "r1", message_id: `mid-${fetchCalls.length}` }),
      };
    };

    const webhookBody = {
      object: "page",
      entry: [
        {
          id: "102191728284856",
          changes: [
            // 1) Normal user comment -> should trigger 1 Private Reply
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "post1_comment1",
                from: { id: "user-999", name: "Yasmine" },
                message: "مهتمة بالسنة الأولى متوسط",
              },
            },
            // 2) Duplicate comment webhook -> should deduplicate
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "post1_comment1",
                from: { id: "user-999", name: "Yasmine" },
                message: "مهتمة بالسنة الأولى متوسط",
              },
            },
            // 3) Page's own comment -> should skip
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "post1_comment_self",
                from: { id: "102191728284856", name: "أستاذ الفيزياء و الرياضيات" },
                message: "رابط التسجيل في أول تعليق",
              },
            },
            // 4) Reaction / Like -> Meta does not allow DM -> should skip safely
            {
              field: "feed",
              value: {
                item: "reaction",
                verb: "add",
                reaction_type: "like",
                from: { id: "user-777", name: "Ali" },
              },
            },
          ],
          messaging: [
            // 5) Page echo -> must never reply in a loop
            {
              sender: { id: "102191728284856" },
              recipient: { id: "psid-user-1" },
              timestamp: 1700000001,
              message: { mid: "m-echo", is_echo: true, text: "رسالة من الصفحة" },
            },
            // 6) Real incoming DM from prospective parent -> Darija text + schedule image
            {
              sender: { id: "psid-user-1" },
              recipient: { id: "102191728284856" },
              timestamp: 1700000002,
              message: { mid: "m-user-1", text: "السلام عليكم وقتاش تقراو رياضيات ثانية متوسط؟" },
            },
          ],
        },
      ],
    };

    const result = await handleMessengerWebhook(webhookBody);
    assert.equal(result.handled, true);
    assert.equal(result.processed, 2);

    // Total outgoing Graph API calls:
    // 1 for comment Private Reply, 1 for DM text reply, 1 for schedule image attachment.
    assert.equal(fetchCalls.length, 3);

    const [commentCall, chatTextCall, chatImageCall] = fetchCalls;
    assert.match(commentCall.url, /\/102191728284856\/messages$/);
    assert.deepEqual(commentCall.body.recipient, { comment_id: "post1_comment1" });
    assert.equal(commentCall.body.messaging_type, undefined);
    assert.match(commentCall.body.message.text, /أهلاً بك Yasmine/);
    assert.match(commentCall.body.message.text, /الأحد على الساعة السادسة مساءً \(18:00\)/);
    assert.match(commentCall.body.message.text, /200 ألف للفصل/);

    assert.deepEqual(chatTextCall.body.recipient, { id: "psid-user-1" });
    assert.equal(chatTextCall.body.messaging_type, "RESPONSE");
    assert.match(chatTextCall.body.message.text, /السنة الثانية متوسط/);
    assert.match(chatTextCall.body.message.text, /الجمعة على الساعة السادسة مساءً \(18:00\)/);

    assert.deepEqual(chatImageCall.body.recipient, { id: "psid-user-1" });
    assert.equal(chatImageCall.body.messaging_type, "RESPONSE");
    assert.deepEqual(chatImageCall.body.message, {
      attachment: {
        type: "image",
        payload: {
          url: "https://acadimia.africacold.fr/images/class-schedule.jpg",
          is_reusable: true,
        },
      },
    });
  });

  it("keeps parent account linking flow exclusive without triggering sales chatbot", async () => {
    fakePrisma.messengerLink.findFirst = async () => ({
      id: "link-1",
      parentPhone: "0556960950",
    });

    const fetchCalls = [];
    global.fetch = async (url, options) => {
      fetchCalls.push(JSON.parse(options.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({ recipient_id: "psid-linked", message_id: "mid-link-1" }),
      };
    };

    const result = await handleMessengerWebhook({
      object: "page",
      entry: [
        {
          id: "102191728284856",
          messaging: [
            {
              sender: { id: "psid-linked" },
              recipient: { id: "102191728284856" },
              timestamp: 1700000005,
              postback: {
                title: "بدء الاستخدام",
                payload: "GET_STARTED",
                referral: { ref: "minasaty_link:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef" },
              },
            },
          ],
        },
      ],
    });

    assert.equal(result.handled, true);
    assert.equal(result.processed, 1);
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0].message.text, /لقد تم تفعيل حسابك الآن/);
    assert.match(fetchCalls[0].message.text, /https:\/\/acadimia\.africacold\.fr\//);
  });
});
