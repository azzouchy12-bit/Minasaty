"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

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
