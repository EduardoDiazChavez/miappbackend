import assert from "node:assert/strict";
import { test } from "node:test";
import { createTicketCode, getNextTicketSequence } from "./ticket-code.js";

test("ticket codes put the sequence before the company code", () => {
  assert.equal(
    createTicketCode("Edo Diaz", "CEC", "CEC", new Date("2026-12-02T00:00:00.000Z"), 16),
    "TKED-02122026-016-CEC",
  );
});

test("legacy customers without saved initials keep the name-based ticket code", () => {
  assert.equal(
    createTicketCode("Jane Doe", undefined, "Acme Consulting", new Date("2026-11-12T00:00:00.000Z"), 2),
    "TKJD-12112026-002-AC",
  );
});

test("the next sequence increments codes in the new and legacy formats", () => {
  assert.equal(getNextTicketSequence("TKJD-12112026-001-ACME"), 2);
  assert.equal(getNextTicketSequence("TKJD-12112026-099-ACME"), 100);
  assert.equal(getNextTicketSequence("TKJD-12112026-ACME-001"), 2);
  assert.equal(getNextTicketSequence("TKJD-12112026-ACME-099"), 100);
});

test("organizations without a correlated ticket start at 001", () => {
  assert.equal(getNextTicketSequence("TKJD-12112026-ACME"), 1);
  assert.equal(getNextTicketSequence(null), 1);
});
