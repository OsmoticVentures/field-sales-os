// What a failed save shows the rep (src/lib/core/plain-error.ts). A plain
// sentence passes; anything carrying plumbing becomes the fallback.
// Run: node --experimental-strip-types tests/plain-error.test.mts
import { plainError } from "../src/lib/core/plain-error.ts";

let failures = 0;
const t = (name: string, got: string, want: string) => {
  if (got !== want) {
    failures++;
    console.error("FAIL", name, { got, want });
  } else console.log("ok  ", name);
};
const FB = "Didn't save. Try again.";

t("plain sentence passes", plainError("Pick a day first."), "Pick a day first.");
t("Error with a plain message passes", plainError(new Error("That day is full.")), "That day is full.");
t("custom fallback", plainError("", "Not scheduled. Try again."), "Not scheduled. Try again.");
t("non-string falls back", plainError({ code: 1 }), FB);
t("null falls back", plainError(null), FB);
t("record id", plainError("No account a_3f9c2e found."), FB);
t("hubspot id", plainError("Company 31827364512 not found"), FB);
t("table name", plainError("insert into nb_touchpoints failed"), FB);
t("HTTP code", plainError("HTTP 500"), FB);
t("status in parens", plainError("Could not save (502)."), FB);
t("PGRST", plainError("PGRST116: JSON object requested"), FB);
t("postgres constraint", plainError('new row violates check constraint "x"'), FB);
t("supabase", plainError("Supabase is down"), FB);
t("fetch TypeError", plainError(new TypeError("Failed to fetch")), FB);
t("safari load failed", plainError("Load failed"), FB);
t("JSON blob", plainError('{"error":"bad"}'), FB);
t("undefined", plainError("Cannot read properties of undefined"), FB);
t("stack", plainError("Error: boom\n    at save (app.js:10:4)"), FB);
t("too long", plainError("This is a sentence. ".repeat(10)), FB);
t("em dash", plainError("Not saved \u2014 try again"), FB);
t("snake_case field", plainError("missing account_id"), FB);

if (failures) {
  console.error(`${failures} failing`);
  process.exit(1);
}
console.log("plain-error: all pass");
