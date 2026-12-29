// What the extension does with one lead from the relay, in the linked tab:
// send a LinkedIn connection request, with a personal note or without one (Settings).
//
// The extension never reads the page. It looks at screenshots through Claude
// (ctx.see) to know where things are and what state the page is in, and acts
// with real clicks and a paste (ctx.input).
//
// ctx: {
//   task:        { key, channel, seq, body: { first_name, url, ... }, raw }
//   tabId, signal, log(level, text), alert(text), pause(reason)
//   navigate(url)        load url in the linked tab and wait for it
//   see(step, prompt, schema, points, shot)  screenshot + AI analysis -> answer
//   settle(before)       screenshot once the page has reacted and stopped moving
//   moved(shot)          has the page changed since that screenshot?
//   input                { click(x,y), paste(text), key(k), wheel(x,y,dy) }
//   wait(ms)
//   templates            message templates from Settings: [{ id, name, text }]
//   withoutNote          true = send invitations without a note (Settings > Lead handling)
//   knowledge            knowledge/ base: .get("linkedin-profile"), .forUrl(url)
// }
// Return { done: true } when the lead is handled (acknowledged on the server),
// or { done: false, reason } to keep it (the run is paused first when needed).

import { target, spot } from "./lib/vision.js";

const NOTE_LIMIT = 300;
const rnd = (a, b) => a + Math.random() * (b - a);

// Randomly browse the profile before acting: scroll around, wander the mouse,
// then scroll back to top so the AI sees the intro card cleanly.
// ~45 % of profiles are browsed; the rest are skipped immediately.
async function browseProfile(ctx) {
  if (Math.random() > 0.45) return;
  const { input, wait, log } = ctx;

  // Pick a viewport-sized reference point for wheel events (centre of visible page).
  const cx = 760, cy = 400;

  const totalMs = Math.round(rnd(8000, 28000));
  const scrolls = 2 + Math.floor(Math.random() * 3); // 2-4 scrolls
  const sliceMs = totalMs / (scrolls + 1);

  log("info", "browsing profile…");

  for (let i = 0; i < scrolls; i++) {
    // Scroll down to a random page position (300-2800 px).
    const delta = Math.round(rnd(300, 2800));
    await input.wheel(cx + Math.round(rnd(-80, 80)), cy + Math.round(rnd(-60, 60)), delta);
    await wait(Math.round(rnd(400, 900)));

    // Wander mouse to 2-3 random spots while reading.
    const wanders = 2 + Math.floor(Math.random() * 2);
    for (let w = 0; w < wanders; w++) {
      await input.move(Math.round(rnd(300, 1200)), Math.round(rnd(150, 700)));
      await wait(Math.round(rnd(sliceMs * 0.15, sliceMs * 0.45)));
    }
  }

  // Sometimes scroll partially back up before returning to top.
  if (Math.random() < 0.4) {
    await input.wheel(cx, cy, -Math.round(rnd(200, 800)));
    await wait(Math.round(rnd(300, 700)));
  }

  // Wheel back to the top so the AI sees the intro card (LinkedIn scrolls an inner
  // element, not the window, so window.scrollTo does nothing).
  const ups = 4 + Math.floor(Math.random() * 2);
  for (let i = 0; i < ups; i++) {
    await input.wheel(cx + Math.round(rnd(-80, 80)), cy + Math.round(rnd(-60, 60)), -Math.round(rnd(2500, 3500)));
    await wait(Math.round(rnd(250, 500)));
  }
  await wait(800);
}

// Shared description of the page for the AI, from what was taught.
const PAGE = `The tab shows LinkedIn. The lead's profile has an intro card at the top of the main (left) column:
cover banner, round photo, the lead's NAME in large text followed by the connection degree ("· 1st", "· 2nd" or "· 3rd"),
headline, location, connections, then a ROW OF BUTTONS under it. That button row is the only one that matters.
Its first button is one of: "Message" (filled blue, paper-plane icon), "Connect" (filled blue, person-with-plus icon),
"Pending" (outlined grey, clock icon) or "Follow". Then "Save in Sales Navigator" (outlined blue pill). Then the More button:
either an outlined pill with the word "More" or a small ROUND outlined button with three dots (…).
IGNORE the right-hand column ("More profiles for you", "People you may know"...) and the Messaging panel or chat tabs:
their buttons belong to OTHER people. Ignore "…" menus on post cards.`;

// Lead -> connection request, in ministeps. The extension knows which step it is on:
// each step sends one screenshot and gets back what state that screen is in and the one
// point to click. Then it clicks, waits until the page stops moving, and goes on.
//   engine "agent":    actions are approved as set in Settings; an unexpected screen goes to the agent
//   engine "scripted": no approvals; an unexpected screen pauses the run
export async function handleTask(ctx) {
  const { task, log } = ctx;
  const first = String(task.body?.first_name || "").trim();
  const url = task.body?.url;
  if (!url || !/^https:\/\/(www\.)?linkedin\.com\//.test(url)) return fail(ctx, `Lead ${task.key} has no LinkedIn URL`);
  if (!first) return fail(ctx, `Lead ${task.key} has no first name`);
  const message = ctx.withoutNote ? null : compose(ctx.templates, first);
  if (!ctx.withoutNote && !message) return fail(ctx, `${first}: no message template fits in ${NOTE_LIMIT} characters with the name`);
  const agent = ctx.engine === "agent";

  log("info", `Lead ${task.key}: ${first}, opening ${url}${agent ? " (agent)" : ""}`);
  await ctx.navigate(url);
  await ctx.wait(2500);
  await browseProfile(ctx);

  let approveAll = !agent;
  const ask = async (action, said, point, sends = false) => {
    if (approveAll) return { ok: true };
    const r = await ctx.approve({ action, reason: said, point, sends });
    if (r.all) approveAll = true;
    return r;
  };

  ctx.input.quick = true;
  const done = [];
  try {
    return await ministeps(ctx, { first, message, ask, done });
  } catch (e) {
    if (!(e instanceof Unexpected)) throw e;
    if (!agent) {
      if (e.dialog) await ctx.input.key("Escape");
      return fail(ctx, `${first}: ${e.message}`);
    }
    log("info", `${first}: ${e.message}. The agent takes over.`);
    done.push(`Note: ${e.message}.`);
    return agentConnect(ctx, { first, message, ask, done });
  }
}

// A screen the ministeps do not know, before anything was sent.
class Unexpected extends Error {
  constructor(message, dialog = false) { super(message); this.dialog = dialog; }
}

const stepSchema = (states, point, extra = {}) => ({
  type: "object", additionalProperties: false, required: ["state", "point", ...Object.keys(extra)],
  properties: { state: { type: "string", enum: states }, point: spot(point), ...extra },
});

async function ministeps(ctx, { first, message, ask, done }) {
  const { log } = ctx;
  let shot = null;
  // One look at the page. While it is still loading, look again (twice at most).
  // still: also look again if the page moved while Claude was answering (the point is old then).
  const look = async (step, prompt, schema, still = false) => {
    for (let i = 0; ; i++) {
      shot = await ctx.settle(i ? null : shot);
      const a = await ctx.see(step, prompt, schema, ["point"], shot);
      if (i === 2) return a;
      if (a.state === "loading") { await ctx.wait(1000); continue; }
      if (!still || !(await ctx.moved(shot))) return a;
      log("info", `The page moved during ${step}: looking again`);
    }
  };
  const approve = async (what, point, sends = false) => {
    const r = await ask(what, "", point, sends);
    if (!r.ok) throw new Unexpected(`the user rejected "${what}"${r.note ? `: "${r.note}"` : ""}; take a different action or finish error`, true);
  };
  const click = async (what, p, sends = false) => {
    if (!(p.x > 0 && p.y > 0)) throw new Unexpected(`no position for ${what}`, true);
    await approve(`Click: ${what}`, p, sends);
    const at = await ctx.input.click(p.x, p.y, p.w, p.h);
    if (sends && at) log("info", `Clicked ${what} at ${at.x},${at.y}`);
    done.push(`Clicked ${what}.`);
  };

  // 1. Profile: Connect in front, or the More button.
  const p = await look("profile", `${PAGE}
state: "1st" = the degree after the name is "· 1st". "pending" = the first button is "Pending".
"connect" = the first button is "Connect" (point = that button). "more" = any other first button (point = the More button of that row).
"not-found" = LinkedIn says the page or profile does not exist ("This page doesn't exist", "Page not found").
"private" = the intro card has loaded and shows "LinkedIn Member" where the name belongs, and has no Connect, Message, Follow or More button: LinkedIn hides this person. "loading" = still blank or loading.
"other" = anything else: another error, a login page, a dialog over the page, no More button.`,
  stepSchema(["1st", "pending", "connect", "more", "not-found", "private", "loading", "other"], "the button to click"));
  if (p.state === "1st") { log("info", `${first}: already connected (1st), skipped`); return { done: true }; }
  if (p.state === "pending") { log("info", `${first}: invitation already pending, skipped`); return { done: true }; }
  if (p.state === "not-found") return skipNotFound(ctx, first);
  if (p.state === "private") return skipPrivate(ctx, first);
  if (p.state !== "connect" && p.state !== "more") throw new Unexpected(`the profile did not show as expected (${p.state})`);
  const t0 = Date.now();
  await click(p.state === "connect" ? "Connect button in the intro card" : "More button in the intro card", p.point);

  // 2. The More menu.
  if (p.state === "more") {
    const m = await look("more-menu", `On a LinkedIn profile the More menu of the intro card should be open: a white drop-down list (View in Sales Navigator,
Send profile in a message, Save to PDF, Follow, Connect, Report…, Block…, About this member).
state: "connect" = the menu has the item "Connect" with a person-with-plus icon (point = that item).
"pending" = it has "Pending" or "Withdraw invitation" instead. "no-connect" = the menu is open without either.
"loading" = no menu is open. Never give the point of another item.`,
    stepSchema(["connect", "pending", "no-connect", "loading"], "the Connect item of the menu"));
    if (m.state === "pending") {
      await ctx.input.key("Escape");
      log("info", `${first}: invitation already pending (in More), skipped`);
      return { done: true };
    }
    if (m.state !== "connect") throw new Unexpected(m.state === "loading" ? "the More menu did not open" : "no Connect in the More menu", m.state !== "loading");
    await click("Connect in the More menu", m.point);
  }

  // 3. "Add a note to your invitation?"
  const button = ctx.withoutNote ? "Send without a note" : "Add a note";
  const d = await look("connect-dialog", `On LinkedIn a dialog should be open over a dimmed page, titled "Add a note to your invitation?", with the person's name in bold
and two buttons at the bottom right: "Add a note" (outlined blue) and "Send without a note" (filled blue).
state: "ready" = that dialog is open (point = its "${button}" button, never the other one). "email" = a dialog asks for the person's email address.
"other" = any other dialog. "loading" = no dialog. name = the person's name in the dialog, "" if none.`,
  stepSchema(["ready", "email", "other", "loading"], `the "${button}" button`, { name: { type: "string" } }), true);
  if (d.state === "email") {
    await ctx.input.key("Escape");
    return skipEmail(ctx, first);
  }
  if (d.state !== "ready") throw new Unexpected(d.state === "loading" ? "the invitation dialog did not open" : "an unknown dialog opened instead of the invitation dialog", d.state !== "loading");
  if (d.name && !d.name.toLowerCase().includes(first.toLowerCase())) throw new Unexpected(`the invitation dialog names "${d.name}", not the lead`, true);
  await click(`"${button}"`, d.point, !!ctx.withoutNote);
  if (ctx.withoutNote) return confirmSent(ctx, { first, t0, before: shot, button, ask });

  // 4. The note box: click it and paste, in one step. The limit must be 300 (Premium).
  const EDITOR = `On LinkedIn a dialog titled "Add a note to your invitation" should be open: a large text box, under it at the right a character
counter like "0/300", then "Cancel" and "Send" at the bottom right.`;
  const editor = () => look("note-editor", `${EDITOR}
state: "ready" = the text box is there (point = the text box). "upsell" = a message says personalized invitations are used up / try Premium.
"email" = the dialog asks for the person's email address. "again" = the dialog still shows the buttons "Add a note" and "Send without a note" (point = the "Add a note" button, never the other one).
"loading" = the dialog is empty or loading.
"other" = anything else. limit = the number after the slash in the counter, 0 if there is no counter.`,
  stepSchema(["ready", "upsell", "email", "again", "loading", "other"], "the note text box, or the button if again", { limit: { type: "integer" } }));
  let e = await editor();
  if (e.state === "again") { // the dialog moved under the first click
    await click('"Add a note" (again)', e.point);
    e = await editor();
  }
  if (e.state === "email") {
    await ctx.input.key("Escape");
    return skipEmail(ctx, first);
  }
  if (e.state === "upsell" || (e.state === "ready" && e.limit !== NOTE_LIMIT)) {
    await ctx.input.key("Escape");
    return premiumOut(ctx, e.state === "upsell" ? "LinkedIn says personalized invitations are used up" : `the counter shows ${e.limit || "no limit"}`);
  }
  if (e.state !== "ready") throw new Unexpected("the note box did not open", true);
  if (!(e.point.x > 0 && e.point.y > 0)) throw new Unexpected("no position for the note box", true);
  await approve(`Paste the note (template "${message.template}", ${message.text.length} characters)`, e.point);
  await ctx.input.click(e.point.x, e.point.y, e.point.w, e.point.h);
  await ctx.wait(120);
  await ctx.input.paste(message.before);
  await ctx.input.paste(first);
  await ctx.input.paste(message.after);
  done.push(`Clicked the note box and pasted the note (${message.text.length} characters).`);
  log("info", `${first}: pasted template "${message.template}" (${message.text.length} chars)`);

  // 5. Check the note, then Send.
  const f = await look("note-filled", `${EDITOR} The text box should now hold a message.
state: "ready" = the box holds text and "Send" is filled blue (point = the "Send" button). "loading" = "Send" is still grey. "other" = anything else.
typed = the number before the slash in the counter.`,
  stepSchema(["ready", "loading", "other"], 'the "Send" button', { typed: { type: "integer" } }), true);
  if (f.state !== "ready") throw new Unexpected("Send is not available after pasting the note", true);
  if (Math.abs((f.typed || 0) - message.text.length) > 3) throw new Unexpected(`the note box shows ${f.typed} characters, expected ${message.text.length}`, true);
  await click('"Send"', f.point, true);
  return confirmSent(ctx, { first, t0, before: shot, button: "Send", ask });
}

// --- recovery: Claude decides each action from screenshots, with approval ------------
// Only when a step above met a screen it does not know (agent engine).
const FORBIDDEN = /\b(report|block|remove connection|withdraw|unfollow|following)\b/i;
const WITHOUT_NOTE = /\bwithout (a |adding a )?note\b/i;

// done: what already happened, one line each.
async function agentConnect(ctx, { first, message, ask, done }) {
  const { log } = ctx;
  const noNote = !!ctx.withoutNote;

  const system = `You are In-Handler, an AI agent working in the user's Chrome tab on their behalf and with their approval.
You see the page ONLY through screenshots and act ONLY through the tools: one action per turn. After each action you get a new screenshot.
Be precise with coordinates: click the center of the element. If something is not where you expect, look again or wait; do not guess.

${PAGE}

What you know about LinkedIn (taught by the user):
- Degree "· 1st" = already connected: there is no Connect. "Pending" (clock icon) as the first button = an invitation is already out.
- Connect is either the FIRST button of the intro card's row (filled blue, person-with-plus icon) or inside the More menu.
- The More menu is a white drop-down: View in Sales Navigator, Send profile in a message, Save to PDF, Follow, Connect, Report…, Block…, About this member.
  If it shows "Pending" or "Withdraw invitation" instead of Connect, the invitation is already out.
- Connect opens a dialog "Add a note to your invitation?" (title WITH a question mark) naming the person in bold, with "Add a note" (outlined)
  and "Send without a note" (filled). ${noNote ? `Use "Send without a note": it sends the invitation at once. Never use "Add a note".` : `Never use "Send without a note".`}
- For some people Connect opens a dialog that asks for their email address instead (to prove you know them). They cannot be invited: never type an email address.
- "Add a note" turns it into "Add a note to your invitation" (no question mark) with a big text box, a gold "PREMIUM" label under it at the left
  and a counter like "0/300" at the right, then "Cancel" and "Send" (grey until there is text, then filled blue).
- Success: a white notice at the BOTTOM LEFT with a green check "Invitation sent to <first name>.", and/or the first button turns into "Pending".

Never click: Report, Block, Remove connection, Withdraw, Following/Unfollow, anything in the right-hand column, the Messaging panel or chat tabs.`;

  const sendSteps = noNote
    ? `   Otherwise, in "Add a note to your invitation?", check the bold name is ${first}'s, then click "Send without a note" (sends = true).
4. Wait 2 seconds.
5.`
    : `   Otherwise, in "Add a note to your invitation?", check the bold name is ${first}'s, then click "Add a note".
4. In the note editor read the counter under the text box. If the limit is not 300 (e.g. "0/200"), or a message says personalized invitations
   are used up / try Premium: press Escape and finish premium_out.
5. Click inside the text box, then call paste_message. The counter must then read ${message.text.length}/300.
6. Click "Send" (sends = true). Then wait 2 seconds.
7.`;
  const taskText = `Task: send a LinkedIn connection request ${noNote ? "WITHOUT a note" : "WITH a personal note"} to ${first}, whose profile is on screen.
1. If LinkedIn says the page or profile does not exist ("This page doesn't exist", "Page not found") -> finish skipped_not_found.
   If the intro card shows "LinkedIn Member" instead of a name and has no Connect, Message, Follow or More button -> finish skipped_private.
   Only for those two: a login page, a blank page, "Something went wrong" or any other error is finish error.
   Otherwise read the intro card. Degree "· 1st" -> finish skipped_connected. First button "Pending" -> finish skipped_pending.
2. If the first button is Connect, click it. Otherwise click the More button (after "Save in Sales Navigator": the word "More" or a round "…"),
   then click "Connect" in the menu (if it shows Pending/Withdraw instead, press Escape and finish skipped_pending).
3. If a dialog asks for ${first}'s email address, now or at any later step before sending: press Escape and finish skipped_email.
${sendSteps} "Invitation sent to ${first}." at the bottom left, or the first button now "Pending" -> finish sent. An error message -> finish error.
If anything else unexpected appears, press Escape if a dialog is open and finish error with what you saw.
Some of these steps may be done already: see "Done so far" and the screenshot, and continue from there. If the note box already holds the text, do not paste again.`;

  const rejected = (r) => `The user rejected this action${r.note ? `: "${r.note}"` : ""}. Take a different action or finish error.`;

  const act = async (name, input, said) => {
    if (name === "click") {
      if (FORBIDDEN.test(input.target || "")) return `Refused: clicking "${input.target}" is never allowed. Choose another action.`;
      const without = WITHOUT_NOTE.test(input.target || "");
      if (without && !noNote) return "Refused: the invitation must have a note. Click \"Add a note\" instead.";
      if (noNote && !without && /\badd a note\b/i.test(input.target || "")) return "Refused: this invitation goes without a note. Click \"Send without a note\" instead.";
      const r = await ask(`Click: ${input.target}`, said, { x: input.x, y: input.y }, !!input.sends || without);
      if (!r.ok) return rejected(r);
      await ctx.input.click(input.x, input.y, input.w, input.h);
      return `Clicked ${input.target}.`;
    }
    if (name === "paste_message") {
      if (noNote) return "Refused: this invitation goes without a note.";
      const r = await ask(`Paste the note (template "${message.template}", ${message.text.length} characters)`, said, null);
      if (!r.ok) return rejected(r);
      await ctx.input.paste(message.before);
      await ctx.input.paste(first);
      await ctx.input.paste(message.after);
      return `Pasted ${message.text.length} characters.`;
    }
    if (name === "press_key") {
      const r = await ask(`Press ${input.key}`, said, null);
      if (!r.ok) return rejected(r);
      await ctx.input.key(input.key);
      return `Pressed ${input.key}.`;
    }
    if (name === "scroll") {
      const r = await ask(`Scroll ${input.direction} ${input.pixels}px`, said, { x: input.x, y: input.y });
      if (!r.ok) return rejected(r);
      const px = Math.max(100, Math.min(1500, input.pixels || 400));
      await ctx.input.wheel(input.x, input.y, input.direction === "up" ? -px : px);
      return `Scrolled ${input.direction}.`;
    }
    if (name === "wait") {
      await ctx.wait(Math.max(1, Math.min(5, input.seconds || 2)) * 1000);
      return "Waited.";
    }
    throw new Error(`Unknown tool ${name}`);
  };

  const res = await ctx.runAgent({
    system, task: taskText, act, done,
    onStep: ({ step, tool, input, said }) => log("info", `Agent step ${step}: ${tool}${input?.target ? ` "${input.target}"` : ""}${tool === "finish" ? ` ${input.status}: ${input.detail}` : ""}${said ? ` (${said.slice(0, 140)})` : ""}`),
  });
  const u = res.usage;
  log("info", `Agent: ${res.steps} steps, ${u.calls} calls, tokens in ${u.input} / cached ${u.cacheRead} / out ${u.output}`);

  if (res.status === "sent") { log("ok", `${first}: invitation sent (${res.detail})`); return { done: true, sent: true }; }
  if (res.status === "skipped_connected") { log("info", `${first}: already connected, skipped`); return { done: true }; }
  if (res.status === "skipped_pending") { log("info", `${first}: invitation already pending, skipped`); return { done: true }; }
  if (res.status === "skipped_email") return skipEmail(ctx, first);
  if (res.status === "skipped_not_found") return skipNotFound(ctx, first);
  if (res.status === "skipped_private") return skipPrivate(ctx, first);
  if (res.status === "premium_out") return premiumOut(ctx, res.detail);
  return fail(ctx, `${first}: ${res.detail || "the agent reported an error"}`);
}

// After Send was clicked: did LinkedIn accept it? The notice can take a moment, so look
// up to 3 times. If the dialog is still open at two looks in a row, the click did not
// register: click the same button again, slowly, where it is now (twice at most).
// Never hands over to the agent: that could send twice.
async function confirmSent(ctx, { first, t0, before, button, ask }) {
  ctx.log("info", `${first}: Send clicked ${((Date.now() - t0) / 1000).toFixed(1)} s after the first click`);
  let r, open = 0, retries = 0;
  for (let i = 0; i < 3; i++) {
    if (i) await ctx.wait(1000);
    const shot = await ctx.settle(i ? null : before);
    r = await ctx.see("result", `${PAGE}
An invitation was just sent. Success shows as a small white notice at the BOTTOM LEFT with a green check mark:
"Invitation sent to ${first}." and/or the first button of the intro card's row now reads "Pending" (clock icon).
result = "sent" if you see either; "error" if an error message, warning or failure notice is shown;
"dialog-open" if the invitation dialog is still open and its "${button}" button can be clicked (point = that button, never another one);
otherwise "unclear", also when that button is grey or shows a spinner. text = the notice or error text, "" if none.`, {
      type: "object", additionalProperties: false, required: ["result", "text", "point"],
      properties: { result: { type: "string", enum: ["sent", "error", "dialog-open", "unclear"] }, text: { type: "string" }, point: spot(`the "${button}" button if dialog-open`) },
    }, ["point"], shot);
    if (r.result === "sent" || r.result === "error") break;
    open = r.result === "dialog-open" ? open + 1 : 0;
    const p = r.point;
    if (open < 2 || retries === 2 || !(p?.x > 0 && p?.y > 0)) continue;
    const ok = await ask(`Click: "${button}" (again)`, "The dialog is still open: the click did not register", p, true);
    if (!ok.ok) break;
    retries++;
    ctx.log("warn", `${first}: the dialog is still open, clicking "${button}" again (${retries}/2)`);
    ctx.input.quick = false; // a slower click, in case the quick one was the problem
    try { await ctx.input.click(p.x, p.y, p.w, p.h); } finally { ctx.input.quick = true; }
    before = shot; open = 0; i = -1; // 3 new looks
  }
  if (r.result === "sent") {
    ctx.log("ok", `${first}: invitation sent (${r.text || "Pending shown"})`);
    return { done: true, sent: true };
  }
  return fail(ctx, `${first}: invitation not confirmed (${r.result}${r.text ? `: ${r.text}` : ""}${retries ? `, after clicking "${button}" ${retries + 1} times` : ""})`);
}

async function premiumOut(ctx, why) {
  await ctx.pause("Premium is out");
  ctx.alert(`⚠️ Premium is out: the invitation note limit is not ${NOTE_LIMIT} (${why}). Running is paused.`);
  return { done: false, reason: "Premium is out" };
}

// --- message check (once an hour) ------------------------------------------------
// Opens the Messaging panel if it is minimised, and reads (from the screenshot):
// whether anything is unread, and who is at the top of the conversation list.
//   - something unread                        -> "new message" alert
//   - top person changed and nothing unread   -> that person received your connection request
//     (an invitation with a note opens a conversation, which moves to the top of the list)
// ctx: { see, input, wait, log, alert, lastTop, lastUnread } ; returns { top, newMessage, from, received }
export async function checkMessages(ctx) {
  const { log } = ctx;
  const panelSchema = {
    type: "object", additionalProperties: false,
    required: ["linkedin", "panel", "header", "unreadBadge"],
    properties: {
      linkedin: { type: "boolean", description: "The page is LinkedIn (blue 'in' logo top left)" },
      panel: { type: "string", enum: ["open", "minimized", "not-visible"] },
      header: target("the word \"Messaging\" in the Messaging panel's header bar (the text label only, not the photo, …, compose or chevron icons)"),
      unreadBadge: { type: "boolean", description: "A red number badge on the Messaging header or the top bar's Messaging icon" },
    },
  };
  const a = await ctx.see("messages-panel", `On LinkedIn the Messaging panel sits at the RIGHT edge. When MINIMIZED only its header bar shows at the
bottom right: the user's small photo, the word "Messaging", "…", a compose icon and a chevron (^). When OPEN it is a tall panel
with "Search messages", tabs "Focused" / "Other" and a list of conversations. When something is unread its header is filled
blue with a red number badge after "Messaging". panel = open / minimized / not-visible. header = the word "Messaging" in the header bar: its size is the size of that word only.`,
  panelSchema, ["header"]);
  if (!a.linkedin) { log("warn", "Message check skipped: the linked tab is not on LinkedIn"); return null; }

  let opened = false;
  if (a.panel !== "open") {
    if (!a.header.found) { log("warn", "Message check: cannot find the Messaging panel"); return null; }
    await ctx.input.click(a.header.x, a.header.y, a.header.w, a.header.h);
    opened = true;
    await ctx.wait(2500);
  }

  const b = await ctx.see("messages-list", `The LinkedIn Messaging panel should be OPEN at the right edge: header "Messaging", "Search messages",
tabs "Focused" / "Other", then a list of conversations. Each row: round photo, the person's NAME and a time or date on the
first line, a preview under it. A row is UNREAD only if it has a small BLUE round badge with a number at its right end
(under the date). A row WITHOUT that blue badge has been seen and is NOT unread, even if its text looks dark or bold, even if
it is recent, and even if its conversation is open in a separate chat window. Ignore separate chat windows entirely: only the
rows of the list count. A preview starting with "You:" means the user wrote last.
panel = open / minimized / not-visible.
unreadFrom = the names on the rows that have the blue number badge (empty if none has one).
newMessage = true only if unreadFrom is not empty. topName = the name on the FIRST row of the list.
topFromYou = whether the first row's preview starts with "You:".
collapse = the chevron (v or ^) at the right end of the panel header, which minimizes the panel.`, {
    type: "object", additionalProperties: false,
    required: ["panel", "newMessage", "unreadFrom", "topName", "topFromYou", "collapse"],
    properties: {
      panel: { type: "string", enum: ["open", "minimized", "not-visible"] },
      newMessage: { type: "boolean" },
      unreadFrom: { type: "array", items: { type: "string" } },
      topName: { type: "string" },
      topFromYou: { type: "boolean" },
      collapse: target("the chevron that minimizes the Messaging panel"),
    },
  }, ["collapse"]);
  if (b.panel !== "open") { log("warn", "Message check: the Messaging panel did not open"); return null; }

  const top = (b.topName || "").trim();
  const from = (b.unreadFrom || []).map((n) => n.trim()).filter(Boolean);
  const result = { top, newMessage: from.length > 0, from, received: null }; // only blue-badge rows count
  if (result.newMessage) {
    // Alert once per unread conversation: a message still unread at the next
    // check is not news again.
    const before = new Set(ctx.lastUnread || []);
    const fresh = result.from.filter((n) => !before.has(n));
    const who = result.from.length ? result.from.join(", ") : "someone";
    if (fresh.length || !result.from.length && !before.size) {
      log("ok", `Message check: new message from ${fresh.length ? fresh.join(", ") : who}`);
      ctx.alert(`📩 New LinkedIn message from ${fresh.length ? fresh.join(", ") : who}.`);
    } else {
      log("info", `Message check: still unread from ${who} (already alerted)`);
    }
  } else if (ctx.lastTop && top && top !== ctx.lastTop) {
    result.received = top;
    log("ok", `Message check: ${top} moved to the top with nothing unread: received your connection request`);
    ctx.alert(`📨 ${top} received your connection request.`);
  } else {
    log("info", `Message check: nothing new (top: ${top || "?"})`);
  }

  if (opened && b.collapse.found) {          // leave the panel as it was
    await ctx.wait(800);
    await ctx.input.click(b.collapse.x, b.collapse.y, b.collapse.w, b.collapse.h);
  }
  return result;
}

// LinkedIn wants the person's email address before it lets anyone invite them.
// Retrying cannot help: the lead counts as handled and the run goes on to the next one.
function skipEmail(ctx, first) {
  ctx.log("warn", `${first}: LinkedIn asks for their email address to connect, skipped`);
  return { done: true };
}

// The profile was deleted or its address changed: nothing to invite, go on to the next lead.
function skipNotFound(ctx, first) {
  ctx.log("warn", `${first}: the LinkedIn profile page does not exist, skipped`);
  return { done: true };
}

// LinkedIn hides the person ("LinkedIn Member", no name, no buttons), usually because they are
// outside the user's network: there is nothing to click, go on to the next lead.
function skipPrivate(ctx, first) {
  ctx.log("warn", `${first}: LinkedIn hides this profile ("LinkedIn Member", no buttons), skipped`);
  return { done: true };
}

// Any failure pauses the run and sends a Telegram alert; the lead stays queued.
async function fail(ctx, reason) {
  ctx.log("error", reason);
  await ctx.pause(reason);
  ctx.alert(`⚠️ Paused: ${reason}`);
  return { done: false, reason };
}

// A random template that fits in the note with "Hi <first name>" at the start.
// Returns { template, text, before, after } where text = completed message (for length checks),
// before = "Hi " and after = rest after the name, so they can be pasted separately.
function compose(templates, first) {
  const options = (templates || []).map((t) => {
    const body = String(t.text || "").replace(/\r\n/g, "\n");
    const hiMatch = /^hi\b[ \t]*/i.exec(body);
    const before = "Hi ";
    const after = hiMatch ? body.slice(hiMatch[0].length) : `\n\n${body}`;
    const text = `${before}${first}${after}`;
    return { template: t.name, text, before, after };
  }).filter((o) => o.text.length <= NOTE_LIMIT);
  if (!options.length) return null;
  return options[Math.floor(Math.random() * options.length)];
}
