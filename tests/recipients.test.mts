import assert from "node:assert/strict";
import { recipientsFor, MAX_RECIPIENTS } from "../src/lib/features/outbound/recipients.ts";

// 2026-12-01: the buyer has no address, the store's bounced, the clerk's store Gmail worked.
const buyer = { email: null };
const clerk = { email: "storeshop@gmail.com" };
assert.equal(recipientsFor("", buyer, [buyer, clerk], "owner@example.net"),
  "storeshop@gmail.com; owner@example.net");

// An address in the visit note leads and is never dropped.
assert.equal(recipientsFor("her email is Buyer@Store.com", buyer, [clerk], "info@store.com").split("; ")[0], "buyer@store.com");

// A person with their own address: theirs, plus the store's, not every colleague's.
assert.equal(recipientsFor("", clerk, [clerk, { email: "x@y.com" }], "info@store.com"), "storeshop@gmail.com; info@store.com");

// Duplicates collapse, the list is bounded, nothing known means null.
assert.equal(recipientsFor("info@store.com", null, [], "INFO@store.com"), "info@store.com");
assert.equal(recipientsFor("a@a.com b@b.com c@c.com d@d.com", null, [], null)!.split("; ").length, MAX_RECIPIENTS);
assert.equal(recipientsFor("", null, [], null), null);
console.log("recipients ok");
