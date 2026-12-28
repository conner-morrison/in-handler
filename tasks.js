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
//   see(step, prompt, schema, points)  screenshot + AI analysis -> answer
//   input                { click(x,y), paste(text), key(k), wheel(x,y,dy) }
//   wait(ms)
//   templates            message templates from Settings: [{ id, name, text }]
//   withoutNote          true = send invitations without a note (Settings > Lead handling)
//   knowledge            knowledge/ base: .get("linkedin-profile"), .forUrl(url)
// }
// Return { done: true } when the lead is handled (acknowledged on the server),
// or { done: false, reason } to keep it (the run is paused first when needed).

import { target } from "./lib/vision.js";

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

export async function handleTask(ctx) {
  if (ctx.engine === "agent") return agentConnect(ctx);
  return scriptedConnect(ctx);
}

// --- agent engine: Claude decides each action from screenshots, with approval ------
const FORBIDDEN = /\b(report|block|remove connection|withdraw|unfollow|following)\b/i;
const WITHOUT_NOTE = /\bwithout (a |adding a )?note\b/i;

async function agentConnect(ctx) {
  const { task, log } = ctx;
  const first = String(task.body?.first_name || "").trim();
  const url = task.body?.url;
  if (!url || !/^https:\/\/(www\.)?linkedin\.com\//.test(url)) return fail(ctx, `Lead ${task.key} has no LinkedIn URL`);
  if (!first) return fail(ctx, `Lead ${task.key} has no first name`);
  const noNote = !!ctx.withoutNote;
  const message = noNote ? null : compose(ctx.templates, first);
  if (!noNote && !message) return fail(ctx, `${first}: no message template fits in ${NOTE_LIMIT} characters with the name`);

  log("info", `Lead ${task.key}: ${first}, opening ${url} (agent)`);
  await ctx.navigate(url);
  await ctx.wait(2500);
  await browseProfile(ctx);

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
   Only for that: a login page, a blank page, "Something went wrong" or any other error is finish error.
   Otherwise read the intro card. Degree "· 1st" -> finish skipped_connected. First button "Pending" -> finish skipped_pending.
2. If the first button is Connect, click it. Otherwise click the More button (after "Save in Sales Navigator": the word "More" or a round "…"),
   then click "Connect" in the menu (if it shows Pending/Withdraw instead, press Escape and finish skipped_pending).
3. If a dialog asks for ${first}'s email address, now or at any later step before sending: press Escape and finish skipped_email.
${sendSteps} "Invitation sent to ${first}." at the bottom left, or the first button now "Pending" -> finish sent. An error message -> finish error.
If anything else unexpected appears, press Escape if a dialog is open and finish error with what you saw.`;

  let approveAll = false;
  const ask = async (action, said, point, sends = false) => {
    if (approveAll) return { ok: true };
    const r = await ctx.approve({ action, reason: said, point, sends });
    if (r.all) approveAll = true;
    return r;
  };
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
    system, task: taskText, act,
    onStep: ({ step, tool, input, said }) => log("info", `Agent step ${step}: ${tool}${input?.target ? ` "${input.target}"` : ""}${tool === "finish" ? ` ${input.status}: ${input.detail}` : ""}${said ? ` (${said.slice(0, 140)})` : ""}`),
  });
  const u = res.usage;
  log("info", `Agent: ${res.steps} steps, ${u.calls} calls, tokens in ${u.input} / cached ${u.cacheRead} / out ${u.output}`);

  if (res.status === "sent") { log("ok", `${first}: invitation sent (${res.detail})`); return { done: true, sent: true }; }
  if (res.status === "skipped_connected") { log("info", `${first}: already connected, skipped`); return { done: true }; }
  if (res.status === "skipped_pending") { log("info", `${first}: invitation already pending, skipped`); return { done: true }; }
  if (res.status === "skipped_email") return skipEmail(ctx, first);
  if (res.status === "skipped_not_found") return skipNotFound(ctx, first);
  if (res.status === "premium_out") {
    await ctx.pause("Premium is out");
    ctx.alert(`⚠️ Premium is out: the invitation note limit is not ${NOTE_LIMIT} (${res.detail}). Running is paused.`);
    return { done: false, reason: "Premium is out" };
  }
  return fail(ctx, `${first}: ${res.detail || "the agent reported an error"}`);
}

// --- taught procedure engine: fixed steps, AI only reads each screenshot -----------
async function scriptedConnect(ctx) {
  const { task, log } = ctx;
  const first = String(task.body?.first_name || "").trim();
  const url = task.body?.url;
  if (!url || !/^https:\/\/(www\.)?linkedin\.com\//.test(url)) return fail(ctx, `Lead ${task.key} has no LinkedIn URL`);
  if (!first) return fail(ctx, `Lead ${task.key} has no first name`);

  log("info", `Lead ${task.key}: ${first}, opening ${url}`);
  await ctx.navigate(url);
  await ctx.wait(2500);
  await browseProfile(ctx);

  // 1. What state is the profile in?
  const profilePrompt = `${PAGE}
Report: page = "profile" if a LinkedIn profile intro card is visible, "not-found" only if LinkedIn says the page or
profile does not exist ("This page doesn't exist", "Page not found"), "error" if LinkedIn shows any other error, "loading" if it is still blank or loading, otherwise "not-profile".
degree = the degree right after the lead's name. firstButton = the label of the FIRST button in the intro card's button row.
connect = that row's Connect button if it is there. more = that row's More button (word "More" or round "…").
dialogOpen = true if a dialog or menu covers the page.`;
  const profileSchema = {
    type: "object", additionalProperties: false,
    required: ["page", "degree", "firstButton", "dialogOpen", "connect", "more", "notes"],
    properties: {
      page: { type: "string", enum: ["profile", "not-found", "error", "loading", "not-profile"] },
      degree: { type: "string", enum: ["1st", "2nd", "3rd", "none", "unknown"] },
      firstButton: { type: "string", enum: ["Message", "Connect", "Pending", "Follow", "Other", "None"] },
      dialogOpen: { type: "boolean" },
      connect: target("the Connect button in the intro card's button row"),
      more: target("the More button (word More or round …) in the intro card's button row"),
      notes: { type: "string", description: "One short sentence on anything unusual" },
    },
  };
  let p = await ctx.see("profile", profilePrompt, profileSchema, ["connect", "more"]);
  if (p.page === "loading") {
    await ctx.wait(4000);
    p = await ctx.see("profile-retry", profilePrompt, profileSchema, ["connect", "more"]);
  }
  if (p.page === "not-found") return skipNotFound(ctx, first);
  if (p.page !== "profile") return fail(ctx, `${first}: the profile did not show (${p.page}). ${p.notes || ""}`);
  if (p.dialogOpen) { await ctx.input.key("Escape"); await ctx.wait(1000); }

  // 2. Decide (taught: 1st = connected, Pending = already invited).
  if (p.degree === "1st") { log("info", `${first}: already connected (1st), skipped`); return { done: true }; }
  if (p.firstButton === "Pending") { log("info", `${first}: invitation already pending, skipped`); return { done: true }; }

  if (p.firstButton === "Connect" && p.connect.found) {
    log("info", `${first}: Connect is in front, clicking it`);
    await ctx.input.click(p.connect.x, p.connect.y, p.connect.w, p.connect.h);
  } else if (p.more.found) {
    log("info", `${first}: opening More to find Connect`);
    await ctx.input.click(p.more.x, p.more.y, p.more.w, p.more.h);
    await ctx.wait(900);
    const m = await ctx.see("more-menu", `${PAGE}
The lead's More menu should be open now: a white drop-down list of items with icons (View in Sales Navigator,
Send profile in a message, Save to PDF, Follow, Connect, Report…, Block…, About this member…).
menuOpen = whether that menu is visible. connect = the menu item "Connect" (person-with-plus icon).
pending = true if the menu has an item "Pending" or "Withdraw invitation" instead of Connect (an invitation is already out).
items = the labels you can see in the menu, top to bottom.`, {
      type: "object", additionalProperties: false, required: ["menuOpen", "connect", "pending", "items"],
      properties: {
        menuOpen: { type: "boolean" },
        connect: target("the Connect item in the open More menu"),
        pending: { type: "boolean" },
        items: { type: "array", items: { type: "string" } },
      },
    }, ["connect"]);
    if (!m.menuOpen) return fail(ctx, `${first}: the More menu did not open`);
    if (m.pending && !m.connect.found) {
      await ctx.input.key("Escape");
      log("info", `${first}: invitation already pending (in More), skipped`);
      return { done: true };
    }
    if (!m.connect.found) {
      await ctx.input.key("Escape");
      return fail(ctx, `${first}: no Connect in the More menu (${(m.items || []).join(", ") || "nothing seen"})`);
    }
    await ctx.input.click(m.connect.x, m.connect.y, m.connect.w, m.connect.h);
  } else {
    return fail(ctx, `${first}: found neither Connect nor More (first button: ${p.firstButton})`);
  }

  // 3. The "Add a note to your invitation?" dialog.
  await ctx.wait(1200);
  const d = await ctx.see("connect-dialog", `A dialog should be open over a dimmed page. The expected one is titled
"Add a note to your invitation?" with two buttons at the bottom right: "Add a note" (outlined blue) and
"Send without a note" (filled blue), and an X at the top right.
dialog = "add-note-question" for that one, "note-editor" if it already shows a note text box ("Add a note to your invitation"
without the question mark), "email-required" if the dialog asks for the person's email address before you can connect, "other" for any other dialog, "none" if there is no dialog.
title = the dialog's title. nameInText = the person's name shown in bold in the dialog text, if any.
addNote = the "Add a note" button. sendWithout = the "Send without a note" button. close = the X.`, {
    type: "object", additionalProperties: false, required: ["dialog", "title", "nameInText", "addNote", "sendWithout", "close"],
    properties: {
      dialog: { type: "string", enum: ["add-note-question", "note-editor", "email-required", "other", "none"] },
      title: { type: "string" },
      nameInText: { type: "string" },
      addNote: target("the Add a note button"),
      sendWithout: target("the Send without a note button"),
      close: target("the X close button of the dialog"),
    },
  }, ["addNote", "sendWithout", "close"]);

  if (d.dialog === "email-required") {
    await ctx.input.key("Escape");
    return skipEmail(ctx, first);
  }
  if (d.dialog === "add-note-question") {
    if (d.nameInText && !d.nameInText.toLowerCase().includes(first.toLowerCase())) {
      await ctx.input.key("Escape");
      return fail(ctx, `${first}: the invitation dialog names "${d.nameInText}", not the lead`);
    }
    if (ctx.withoutNote) {
      if (!d.sendWithout.found) { await ctx.input.key("Escape"); return fail(ctx, `${first}: no "Send without a note" button in the dialog`); }
      log("info", `${first}: sending the invitation without a note`);
      await ctx.input.click(d.sendWithout.x, d.sendWithout.y, d.sendWithout.w, d.sendWithout.h);
      return confirmSent(ctx, first);
    }
    if (!d.addNote.found) { await ctx.input.key("Escape"); return fail(ctx, `${first}: no "Add a note" button in the dialog`); }
    await ctx.input.click(d.addNote.x, d.addNote.y, d.addNote.w, d.addNote.h);
    await ctx.wait(1000);
  } else if (d.dialog !== "note-editor" || ctx.withoutNote) {
    if (d.dialog !== "none") await ctx.input.key("Escape");
    return fail(ctx, `${first}: expected the invitation dialog, saw ${d.dialog === "none" ? "no dialog" : `"${d.title}"`}`);
  }

  // 4. Note editor: the limit must be 300 (Premium).
  const editorSchema = {
    type: "object", additionalProperties: false,
    required: ["dialog", "counter", "limit", "typed", "premium", "upsell", "noteBox", "send", "sendEnabled"],
    properties: {
      dialog: { type: "string", enum: ["note-editor", "other", "none"] },
      counter: { type: "string", description: "The character counter under the note box exactly as shown, e.g. 0/300" },
      limit: { type: "integer", description: "The number after the slash in the counter, 0 if there is no counter" },
      typed: { type: "integer", description: "The number before the slash in the counter" },
      premium: { type: "boolean", description: "A small gold PREMIUM label under the note box" },
      upsell: { type: "boolean", description: "A message that free personalized invitations are used up / try Premium" },
      noteBox: target("the note text box"),
      send: target("the Send button"),
      sendEnabled: { type: "boolean", description: "Send looks active (filled blue), not greyed out" },
    },
  };
  const editorPrompt = `A dialog titled "Add a note to your invitation" should be open: a line of text, a large text box
(placeholder "Ex: We know each other from…"), under it at the left a small gold "PREMIUM" label and at the right a
character counter like "0/300", then "Cancel" and "Send" at the bottom right. dialog = "note-editor" if so.`;
  const e = await ctx.see("note-editor", editorPrompt, editorSchema, ["noteBox", "send"]);
  if (e.dialog !== "note-editor") { if (e.dialog === "other") await ctx.input.key("Escape"); return fail(ctx, `${first}: the note box did not open`); }
  if (e.upsell || e.limit !== NOTE_LIMIT) {
    await ctx.input.key("Escape");
    await ctx.pause("Premium is out");
    ctx.alert(`⚠️ Premium is out: the invitation note limit is ${e.limit || "not shown"} (counter "${e.counter}"), not ${NOTE_LIMIT}. Running is paused.`);
    return { done: false, reason: "Premium is out" };
  }

  // 5. Message: random template that fits; paste "Hi " then name then the rest separately.
  const message = compose(ctx.templates, first);
  if (!message) return fail(ctx, `${first}: no message template fits in ${NOTE_LIMIT} characters with the name`);
  log("info", `${first}: pasting template "${message.template}" (${message.text.length} chars)`);
  if (!e.noteBox.found) { await ctx.input.key("Escape"); return fail(ctx, `${first}: cannot find the note box`); }
  await ctx.input.click(e.noteBox.x, e.noteBox.y, e.noteBox.w, e.noteBox.h);
  await ctx.wait(300);
  await ctx.input.paste(message.before);
  await ctx.input.paste(first);
  await ctx.input.paste(message.after);
  await ctx.wait(700);

  const f = await ctx.see("note-filled", `${editorPrompt}\nThe note box should now contain a message.`, editorSchema, ["noteBox", "send"]);
  if (f.dialog !== "note-editor") return fail(ctx, `${first}: the note dialog closed before sending`);
  if (Math.abs((f.typed || 0) - message.text.length) > 3) {
    await ctx.input.key("Escape");
    return fail(ctx, `${first}: the note box shows ${f.counter}, expected ${message.text.length}/${NOTE_LIMIT}`);
  }
  if (!f.send.found || !f.sendEnabled) { await ctx.input.key("Escape"); return fail(ctx, `${first}: Send is not available`); }

  // 6. Send.
  log("info", `${first}: sending the invitation`);
  await ctx.input.click(f.send.x, f.send.y, f.send.w, f.send.h);
  return confirmSent(ctx, first);
}

// After the invitation was sent: did LinkedIn accept it?
async function confirmSent(ctx, first) {
  await ctx.wait(2000);
  const r = await ctx.see("result", `${PAGE}
An invitation was just sent. Success shows as a small white notice at the BOTTOM LEFT with a green check mark:
"Invitation sent to ${first}." and/or the first button of the intro card's row now reads "Pending" (clock icon).
result = "sent" if you see either; "error" if an error message, warning or failure notice is shown;
"dialog-open" if the invitation dialog is still open; otherwise "unclear".
toast = the bottom-left notice text if any. pending = whether the intro card's first button is "Pending".
errorText = any error text.`, {
    type: "object", additionalProperties: false, required: ["result", "toast", "pending", "errorText"],
    properties: {
      result: { type: "string", enum: ["sent", "error", "dialog-open", "unclear"] },
      toast: { type: "string" },
      pending: { type: "boolean" },
      errorText: { type: "string" },
    },
  });

  if (r.result === "sent") {
    ctx.log("ok", `${first}: invitation sent (${r.toast || "Pending shown"})`);
    return { done: true, sent: true };
  }
  return fail(ctx, `${first}: invitation not confirmed (${r.result}${r.errorText ? `: ${r.errorText}` : ""})`);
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
