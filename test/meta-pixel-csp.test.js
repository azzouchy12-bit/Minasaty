"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)); },
    clear: () => { map.clear(); },
  };
}

function loadMetaPixelHarness({ pathname = "/parent-dashboard.html", localStorage = createStorage(), sessionStorage = createStorage() } = {}) {
  const events = [];
  const fbq = function (cmd, eventName, params, opts) {
    events.push({ cmd, eventName, params, opts });
  };
  const windowObj = {
    location: { pathname },
    fbq,
  };
  const context = {
    window: windowObj,
    document: { createElement: () => ({}), getElementsByTagName: () => [{}] },
    localStorage,
    sessionStorage,
    console,
    Date,
    Number,
    Boolean,
    String,
    Math,
  };
  const code = fs.readFileSync(path.join(root, "public/js/meta-pixel.js"), "utf8");
  vm.runInNewContext(code, context);
  return { window: windowObj, events, localStorage, sessionStorage };
}

test("Helmet CSP allows Meta Pixel form-action beacon to facebook.com", () => {
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const metaPixel = fs.readFileSync(path.join(root, "public/js/meta-pixel.js"), "utf8");
  const registerJs = fs.readFileSync(path.join(root, "public/js/register.js"), "utf8");
  assert.match(server, /"form-action":\s*\[\s*"'self'"\s*,\s*"https:\/\/www\.facebook\.com"\s*\]/);
  assert.match(metaPixel, /const PIXEL_ID = "1083401864702997"/);
  assert.match(metaPixel, /window\.trackMetaRegistration\s*=\s*function/);
  assert.match(metaPixel, /window\.fbq\('track',\s*'Lead'/);
  assert.match(registerJs, /window\.trackMetaRegistration\?\.\(payload\)/);
});

test("Meta Pixel Purchase uses actual amountDue or enrollment pricing and skips unpaid accounts", () => {
  const localStorage = createStorage();

  // 1) SofizPay single subject (amountDue: 1030)
  const h1 = loadMetaPixelHarness({ localStorage });
  h1.window.trackMetaActivatedStudent({
    id: "stu-1",
    studentName: "Amine",
    level: "السنة الرابعة",
    paymentStage: "PAID",
    amountDue: 1030,
    mathEnrollment: true,
    physicsEnrollment: false,
    subscriptionStartDate: "2026-12-01",
  });
  const purchase1 = h1.events.find((e) => e.eventName === "Purchase");
  const complete1 = h1.events.find((e) => e.eventName === "CompleteRegistration");
  assert.ok(complete1);
  assert.equal(purchase1.params.value, 1030);
  assert.equal(purchase1.params.currency, "DZD");

  // 2) BaridiMob approved BOTH subjects (amountDue reset to 0 -> derives 4000)
  const h2 = loadMetaPixelHarness({ localStorage });
  h2.window.trackMetaActivatedStudent({
    id: "stu-2",
    studentName: "Sara",
    level: "السنة الثالثة",
    paymentStage: "PAID",
    amountDue: 0,
    mathEnrollment: true,
    physicsEnrollment: true,
    subscriptionStartDate: "2026-12-01",
  });
  const purchase2 = h2.events.find((e) => e.eventName === "Purchase");
  assert.equal(purchase2.params.value, 4000);

  // 3) BaridiMob approved ONE subject (amountDue: 0 -> derives 2000)
  const h3 = loadMetaPixelHarness({ localStorage });
  h3.window.trackMetaActivatedStudent({
    id: "stu-3",
    studentName: "Yanis",
    level: "السنة الأولى",
    paymentStage: "PAID",
    amountDue: 0,
    mathEnrollment: false,
    physicsEnrollment: true,
    subscriptionStartDate: "2026-12-01",
  });
  const purchase3 = h3.events.find((e) => e.eventName === "Purchase");
  assert.equal(purchase3.params.value, 2000);

  // 4) Unpaid PROMISED / University free activation fires CompleteRegistration but NOT Purchase
  const h4 = loadMetaPixelHarness({ localStorage });
  h4.window.trackMetaActivatedStudent({
    id: "stu-4",
    studentName: "Ines",
    level: "السنة الثانية",
    paymentStage: "PROMISED",
    amountDue: 2000,
    mathEnrollment: true,
    physicsEnrollment: true,
  });
  assert.equal(h4.events.some((e) => e.eventName === "CompleteRegistration"), true);
  assert.equal(h4.events.some((e) => e.eventName === "Purchase"), false);

  // 5) Re-opening in a fresh tab (empty sessionStorage, shared localStorage) does not resend duplicates,
  // while renewing with a new subscriptionStartDate fires fresh events.
  const h5 = loadMetaPixelHarness({ localStorage, sessionStorage: createStorage() });
  h5.window.trackMetaActivatedStudent({
    id: "stu-1",
    studentName: "Amine",
    level: "السنة الرابعة",
    paymentStage: "PAID",
    amountDue: 1030,
    mathEnrollment: true,
    physicsEnrollment: false,
    subscriptionStartDate: "2026-12-01",
  });
  assert.equal(h5.events.length, 0);

  h5.window.trackMetaActivatedStudent({
    id: "stu-1",
    studentName: "Amine",
    level: "السنة الرابعة",
    paymentStage: "PAID",
    amountDue: 2030,
    mathEnrollment: true,
    physicsEnrollment: true,
    subscriptionStartDate: "2027-03-01",
  });
  assert.equal(h5.events.length, 2);
  assert.equal(h5.events[0].eventName, "CompleteRegistration");
  assert.equal(h5.events[1].eventName, "Purchase");
  assert.equal(h5.events[1].params.value, 2030);
});
