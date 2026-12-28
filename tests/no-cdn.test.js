// The app must not load code from a public CDN: on 28 Dec 2026 jsDelivr's bot
// check blocked our connection, which stops Microsoft sign-in from loading.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

test("index.html loads nothing from a CDN", () => {
  for (const cdn of ["cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com"])
    assert.ok(!html.includes(cdn), "still loads something from " + cdn);
});

test("the Microsoft sign-in library is in this repository", () => {
  const src = html.match(/<script src="(shared\/vendor\/msal-browser[^"]+)"/);
  assert.ok(src, "sign-in library script tag is missing");
  const msal = require(path.join(ROOT, src[1]));
  assert.equal(typeof msal.PublicClientApplication, "function");
});
