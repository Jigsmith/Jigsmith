/* Where Modify's modules are wired together, driven through the shipped source:
 * the shipped createModifyServices over testdom, with a composer that really
 * sends.
 *
 * The one behaviour here is the read-only conversation (Exh-xj41): an explicit
 * conversation or live link on an instance with no agent renders the transcript
 * with nothing that would send. The stylesheet hides the reply form, the
 * composer's field and Send, and Stop; this asserts the guard behind that, so a
 * control reached another way — by a script, by a keyboard before the sheet
 * loaded — still cannot post a request to a server with no process to run it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPageScript } from "./testdom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_JS = path.join(here, "modify-services.js");
const CONVERSATION_CSS = path.join(here, "modify-conversation.css");

// The page as the server renders a conversation link with no agent behind it:
// #modify-mode carries data-modify-history, and the pill's field and the
// conversation's foot would be in the document if the stylesheet let them show.
async function servicesPage({ storage, noAgent = true, modifyPrivate = false, privacyAnswer = null,
  attachmentsEnabled = false, sessionAttachments = [], sessionRevision = 0,
  apiFetch: customFetch = null, apiEventSource: customEventSource = null,
  htmx = { swap() {} }, timers = null } = {}) {
  const posts = [];
  let revision = 0;
  const defaultFetch = async (apiPath, options = {}) => {
    // A query names the process a change is for; the route is the path.
    const [route, query = ""] = apiPath.split("?");
    posts.push({ path: route, query, method: options.method || "GET", body: options.body });
    // The artifact read is the version preflight every send makes; a created
    // session needs an id and reports what it is held to, as does a privacy
    // change. Everything else only has to answer.
    let body = { version_seq: 1, id: "art-1" };
    if (route === "/api/agent/sessions") {
      body = { id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-1",
        private_state: modifyPrivate, privacy_revision: 0,
        attachments: sessionAttachments, attachment_revision: sessionRevision };
    } else if (route.endsWith("/privacy")) {
      if (privacyAnswer) return privacyAnswer(options);
      body = { private_state: JSON.parse(options.body).private_state, privacy_revision: ++revision };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  const page = loadPageScript([], {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    visualViewport: null,
    navigator: {},
    FormData,
    File,
    ...(storage && { localStorage: storage }),
    AbortController,
    htmx,
    ...(timers && { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }),
    apiFetch: customFetch || defaultFetch,
    // A send opens the run's stream; this page is not what is being tested here.
    apiEventSource: customEventSource || (() => ({ close() {}, onopen: null, onmessage: null, onerror: null }))
  });
  const root = page.byId("modify-mode");
  // What gallery.go writes for an owner's conversation link on an instance with
  // no agent.
  if (noAgent) root.dataset.modifyHistory = "true";
  if (modifyPrivate) root.dataset.modifyPrivate = "true";
  if (attachmentsEnabled) root.dataset.attachmentsEnabled = "true";
  // testdom keeps no attributes; the toggle's pressed state is one.
  const toggle = page.byId("modify-private-toggle"), attributes = new Map();
  toggle.setAttribute = (name, value) => attributes.set(name, String(value));
  toggle.getAttribute = (name) => attributes.get(name) ?? null;
  root.ownerDocument = page.document;

  // The shell's callbacks: this module only ever tells it things.
  const shellCalls = [];
  const runs = [];
  const shell = {
    pulseMark: () => shellCalls.push("pulseMark"),
    openComposer: () => shellCalls.push("openComposer"),
    setMarks: () => shellCalls.push("setMarks"),
    setRun: run => { runs.push(run); shellCalls.push("setRun"); },
    setPen: () => shellCalls.push("setPen"),
    questionReady: () => shellCalls.push("questionReady"),
    openConversation: () => shellCalls.push("openConversation")
  };

  const { createModifyServices, noAgentRefusal } = await page.loadModule(SERVICES_JS);
  const services = createModifyServices({
    root, frame: page.frame, artifactId: "art-1", shell
  });
  const send = async (text) => {
    page.byId("modify-request").value = text;
    return services.composer.sendDraft();
  };
  return { ...page, root, services, send, posts, shellCalls, runs, noAgentRefusal, shell };
}

test("a conversation with no agent behind it refuses a send and posts nothing", async () => {
  const page = await servicesPage();

  page.root.dataset.modifyReadingHistory = "true";
  const result = await page.send("Change the heading");

  assert.equal(result.kind, "rejected");
  assert.match(result.message, /no agent/);
  assert.deepEqual(page.posts, [], "nothing is posted to a server that has no process to run it");
  assert.equal(page.root.dataset.modifyReadingHistory, "true",
    "and the refusal does not move the panel off the transcript it was reading");
  page.services.dispose();
});

test("the same send on an ordinary Modify page still reaches the session", async () => {
  const page = await servicesPage({ noAgent: false });

  assert.equal(page.noAgentRefusal(page.root), null);
  const result = await page.send("Change the heading");

  assert.equal(result.kind, "accepted", "a page with an agent behind it sends as it always did");
  assert.equal(page.posts.some((call) => call.method === "POST"), true);
  page.services.dispose();
});

// Private saved data (Exh-uf6a): the toggle starts at the artifact's default and
// otherwise shows only what the server confirmed. A press changes the
// conversation, starting one if there is none, and prompts carry nothing.
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("a press changes the conversation, and the toggle shows it once the server has it", async () => {
  const page = await servicesPage({ noAgent: false, modifyPrivate: true });
  const toggle = page.byId("modify-private-toggle");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(page.byId("modify-private-note").hidden, false);

  assert.equal((await page.send("Tidy the layout")).kind, "accepted");
  const prompt = page.posts.find((call) => call.path.includes("/prompt"));
  assert.equal("private_state" in JSON.parse(prompt.body), false, "a prompt never carries the choice");

  toggle.click();
  assert.equal(toggle.getAttribute("aria-busy"), "true", "busy while the change is on its way");
  assert.equal(toggle.getAttribute("aria-pressed"), "true", "and still showing what holds now");
  toggle.click();
  await flush();
  const changes = page.posts.filter((call) => call.path.endsWith("/privacy"));
  assert.deepEqual(changes.map((call) => [call.method, JSON.parse(call.body)]), [["PUT", { private_state: false }]],
    "a second press while busy is not a second change");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle.getAttribute("aria-busy"), "false");
  assert.equal(page.byId("modify-private-note").hidden, true);
  page.services.dispose();
});

test("Modify looks private exactly while the server says it is", async () => {
  const page = await servicesPage({ noAgent: false });
  assert.equal(page.root.dataset.private, "false");
  page.byId("modify-private-toggle").click();
  assert.equal(page.root.dataset.private, "false", "a press alone changes no look");
  await flush();
  assert.equal(page.root.dataset.private, "true");
  page.services.privacy.show(false, 9);
  assert.equal(page.root.dataset.private, "false", "a change from another tab takes the look away too");
  page.services.dispose();
});

test("a live conversation looks like nothing in particular until it says what it is held to", async () => {
  const page = await servicesPage({ noAgent: false, modifyPrivate: true });
  const { privacy } = page.services;
  const toggle = page.byId("modify-private-toggle");
  const look = () => [page.root.dataset.private, toggle.getAttribute("aria-pressed"), toggle.getAttribute("aria-busy")];
  privacy.hold();
  assert.deepEqual(look(), ["false", "mixed", "true"], "the artifact's private default is not claimed for it");
  toggle.click();
  await flush();
  assert.equal(page.posts.length, 0, "and there is nothing yet to change");
  privacy.adopt(false, 2);
  privacy.release();
  assert.deepEqual(look(), ["false", "false", "false"]);

  privacy.adopt();
  privacy.hold();
  privacy.release();
  assert.deepEqual(look(), ["true", "true", "false"], "an attachment that failed leaves the default");
  page.services.dispose();
});

test("a change nobody can confirm looks neutral, and the next press and message mean private", async () => {
  const page = await servicesPage({ noAgent: false, modifyPrivate: true,
    privacyAnswer: () => Promise.reject(new TypeError("network")) });
  const { privacy } = page.services;
  const toggle = page.byId("modify-private-toggle");
  await page.send("Tidy the layout");
  toggle.click();
  await flush();
  assert.equal(page.root.dataset.private, "false", "it may already be off, so nothing says private");
  assert.equal(page.byId("modify-private-note").hidden, true);
  assert.equal(toggle.getAttribute("aria-pressed"), "mixed");
  assert.equal(privacy.intended, true, "a message sent now is refused unless the conversation is private");

  toggle.click();
  await flush();
  const asked = page.posts.filter((call) => call.method === "PUT").map((call) => JSON.parse(call.body).private_state);
  assert.deepEqual(asked, [false, true]);

  assert.equal(privacy.show(true, 0), false);
  assert.equal(page.root.dataset.private, "false", "a report may predate the change, so it does not end the doubt");
  privacy.show(false, 3);
  privacy.settle(true, 2);
  assert.equal(page.root.dataset.private, "false", "nor does an answer older than a report heard meanwhile");
  privacy.settle(true, 4);
  assert.equal(page.root.dataset.private, "true", "a later answer does");
  page.services.dispose();
});

test("a retry's answer that another tab's change has overtaken does not look private", async () => {
  let answer = () => Promise.reject(new TypeError("network"));
  const page = await servicesPage({ noAgent: false, modifyPrivate: true, privacyAnswer: (options) => answer(options) });
  const toggle = page.byId("modify-private-toggle");
  await page.send("Tidy the layout");
  toggle.click();
  await flush();
  let land;
  answer = () => new Promise((resolve) => { land = resolve; });
  toggle.click();
  await flush();
  page.services.privacy.show(false, 3);
  land({ ok: true, status: 200, json: async () => ({ private_state: true, privacy_revision: 2 }) });
  await flush();
  assert.equal(page.root.dataset.private, "false");
  assert.equal(toggle.getAttribute("aria-pressed"), "mixed");
  page.services.dispose();
});

test("turning private on explains it once in this browser", async () => {
  const kept = new Map();
  const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  const open = async (options) => {
    const page = await servicesPage({ noAgent: false, storage, ...options });
    const dialog = page.byId("modify-private-help");
    let shown = 0;
    Object.assign(dialog, { isConnected: true, open: false, querySelector: () => null,
      showModal() { shown++; this.open = true; }, close() { this.open = false; } });
    // A browser bubbles this from the dialog to Modify's root; testdom does not.
    dialog.addEventListener("help-tip:opened", (event) => page.root.dispatchEvent(event));
    return { ...page, dialog, toggle: page.byId("modify-private-toggle"), shown: () => shown };
  };

  const off = await open({ modifyPrivate: true });
  assert.equal(off.shown(), 0, "a private default opens nothing by itself");
  off.toggle.click();
  await flush();
  assert.equal(off.shown(), 0, "nor does turning it off");
  off.services.dispose();

  const first = await open();
  let dictating = true;
  first.services.composer.cancelDictation = () => { dictating = false; };
  first.toggle.click();
  assert.equal(dictating, false, "nothing said behind the dialog is heard");
  assert.equal(first.shown(), 1);
  await flush();
  assert.equal(first.root.dataset.private, "true", "the explanation does not hold up the change");
  first.services.dispose();

  const later = await open();
  later.toggle.click();
  await flush();
  assert.equal(later.shown(), 0);
  later.services.dispose();
});

test("private ending behind its explanation leaves focus where the person answers next", async () => {
  const page = await servicesPage({ noAgent: false, modifyPrivate: true });
  const focused = [];
  page.byId("modify-reply-text").focus = () => focused.push("reply");
  const query = page.root.querySelector;
  page.root.querySelector = selector => selector === '[data-interaction-id][data-pending="true"]'
    ? { focus: () => focused.push("question") } : query?.call(page.root, selector) ?? null;
  page.root.dataset.surface = "conversation";
  page.services.privacy.show(false, 1);
  page.byId("modify-private-help").dispatchEvent({ type: "modal:closed" });
  page.root.dataset.answerIn = "card";
  page.byId("modify-private-help").dispatchEvent({ type: "modal:closed" });
  assert.deepEqual(focused, ["reply", "question"], "the reply field is hidden while a card is open");
  page.services.dispose();
});

test("a press with no conversation yet starts one and changes it", async () => {
  const page = await servicesPage({ noAgent: false });
  const toggle = page.byId("modify-private-toggle");
  toggle.click();
  await flush();
  assert.deepEqual(page.posts.filter((call) => call.method !== "GET").map((call) => [call.method, call.path]), [
    ["POST", "/api/agent/sessions"],
    ["PUT", "/api/agent/sessions/session-1/privacy"]
  ]);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  page.services.dispose();
});

test("a press made before the conversation starts still holds a message sent while it settles", async () => {
  let fail;
  // The change fails without a word; asked afterwards, the server says
  // nothing changed.
  const unchanged = { ok: true, status: 200, json: async () => ({ private_state: false, privacy_revision: 0 }) };
  const page = await servicesPage({ noAgent: false,
    privacyAnswer: (options) => options.method === "GET" ? Promise.resolve(unchanged)
      : new Promise((resolve) => { fail = () => resolve({ ok: false, status: 500, json: async () => ({}) }); }) });
  const toggle = page.byId("modify-private-toggle");
  toggle.click();
  await flush();
  assert.ok(page.posts.some((call) => call.path.endsWith("/privacy")), "the conversation started and the change left");
  assert.equal(toggle.getAttribute("aria-busy"), "true", "starting the conversation did not forget the press");

  const sending = page.send("Summarize my entries");
  await flush();
  fail();
  await sending;
  const prompt = page.posts.find((call) => call.path.endsWith("/prompt"));
  assert.equal(JSON.parse(prompt.body).expect_private_state, true,
    "sent meaning private, so the server refuses it while the conversation is not");
  assert.equal(toggle.getAttribute("aria-pressed"), "false", "the change failed, and the toggle says so");
  page.services.dispose();
});

test("reports settle on the latest choice, whatever order they arrive in", async () => {
  const page = await servicesPage({ noAgent: false });
  const { privacy } = page.services;
  const toggle = page.byId("modify-private-toggle");

  privacy.show(true, 2);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  privacy.show(false, 1);
  assert.equal(toggle.getAttribute("aria-pressed"), "true", "an older report does not undo a newer one");
  privacy.show(false, 3);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");

  privacy.show(true, 4);
  privacy.adopt();
  assert.equal(toggle.getAttribute("aria-pressed"), "false", "no conversation: the artifact's default");
  privacy.adopt(true, 0);
  assert.equal(toggle.getAttribute("aria-pressed"), "true", "another conversation counts its own changes");
  page.services.dispose();
});

test("the read-only page hides the reply form, the composer's field and Stop", async () => {
  const css = readFileSync(CONVERSATION_CSS, "utf8");

  // The root's data-modify-history is a property of the render, not of a view:
  // there is no current conversation to switch back to on such a page, so the
  // rules hang off it directly.
  assert.match(css, /#modify-mode\[data-modify-history="true"\] \.modify-conversation-foot[^{]*\{display:none\}/,
    "the reply form and Stop are the conversation foot");
  assert.match(css, /#modify-mode\[data-modify-history="true"\] #modify-pill \.modify-field[^{]*\{display:none\}/,
    "the composer's field and its Send are the pill's form");
});

test("the attachments interface follows active state, reuses only in-conversation and marks removals", async () => {
  const saved = { id: "att-1", name: "shot.png", mime_type: "image/png", size: 10 };
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    sessionAttachments: [saved], sessionRevision: 2 });
  assert.equal(await page.services.session.prepare(), true);
  await page.document.dispatchEvent({
    type: "jigsmith:agent-session-changed",
    detail: { sessionId: "session-1", previousSessionId: null }
  });
  assert.equal(page.services.currentConversationId(), "session-1");
  const list = page.byId("modify-attachment-list");
  assert.equal(list.children.length, 1, "the server's active file reaches the composer");

  const other = { id: "att-2", name: "notes.txt", mime_type: "text/plain", size: 4 };
  assert.equal(page.services.reuseAttachments("another-conversation", other), false,
    "reuse refuses a different conversation");
  assert.equal(page.services.reuseAttachments("session-1", other), true);
  assert.match(textOf(list.children[0]), /notes\.txt/);

  page.services.reportAttachmentRemoval(other.id);
  assert.match(list.children[0].className, /is-unavailable/);
  assert.match(page.byId("modify-draft-status").textContent, /no longer available/);
  page.services.dispose();

  const off = await servicesPage({ noAgent: false, sessionAttachments: [saved], sessionRevision: 2 });
  assert.equal(await off.services.session.prepare(), true);
  await off.document.dispatchEvent({
    type: "jigsmith:agent-session-changed",
    detail: { sessionId: "session-1", previousSessionId: null }
  });
  assert.equal(off.services.reuseAttachments("session-1", saved), false,
    "reuse stays off while uploads are disabled");
  off.services.dispose();
});

test("discard warning includes explicit draft files, including a file-only draft", async () => {
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true });
  assert.equal(await page.services.session.prepare(), true);
  const input = page.byId("modify-file-input");
  input.files = [{ name: "notes.txt", type: "text/plain", size: 5 }];
  await input.dispatchEvent({ type: "change" });
  assert.equal(page.services.composer.hasDraftAttachments(), true);
  assert.equal(page.byId("modify-request").value, "");
  const warnings = [];
  page.window.confirm = message => { warnings.push(message); return false; };
  const row = { dataset: { provider: "bearer", connectionRequest: "request-events" } };
  const link = { href: "https://app.test/connections?artifact=art-1#connection-access",
    closest: selector => selector === "a" ? link : row };
  let prevented = false;
  await page.byId("agent-connection-requests").dispatchEvent({
    type: "click", target: link, preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /attached files/);
  assert.doesNotMatch(warnings[0], /marks|queued/);
  page.services.dispose();
});


const reply = (status, body = {}, headers = {}) => {
  const values = Object.fromEntries(Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), String(value)]));
  return {
    ok: status < 400,
    status,
    headers: { get: name => values[String(name).toLowerCase()] ?? null },
    json: async () => body
  };
};

function controlledAgent({ attachments = [], revision = 0, prompt, ticket, create }) {
  const calls = [];
  const sources = [];
  const apiFetch = async (url, options = {}) => {
    const [route, query = ""] = String(url).split("?");
    const call = { route, query, method: options.method || "GET", body: options.body,
      headers: options.headers || {} };
    calls.push(call);
    if (route === "/api/artifacts/art-1") return reply(200, { version_seq: 7 });
    if (route === "/api/agent/key") return reply(200, { configured: true });
    if (route === "/api/agent/sessions" && call.method === "POST") {
      if (create) return create(call);
      return reply(201, { id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-1",
        stream_id: "stream-1", attachments, attachment_revision: revision,
        private_state: false, privacy_revision: 0 });
    }
    if (route.endsWith("/ticket") && call.method === "POST") {
      return ticket ? ticket(call) : reply(201, { sse_ticket: "ticket-2" });
    }
    if (route.endsWith("/prompt") && call.method === "POST") return prompt(call);
    return reply(200, {});
  };
  const apiEventSource = (url, ticket) => {
    const listeners = {};
    const source = {
      url, ticket, closed: false,
      close() { source.closed = true; },
      addEventListener(type, handler) { listeners[type] = handler; },
      emit(event) {
        source.onmessage?.({ data: JSON.stringify(event), lastEventId: "" });
      }
    };
    sources.push(source);
    return source;
  };
  return { apiFetch, apiEventSource, calls, sources, latest: () => sources[sources.length - 1] };
}

const submissionHeader = "X-Jigsmith-Submission-ID";

async function lateAcceptancePage(options = {}) {
  const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
  const prompts = [];
  const submissions = [];
  const agent = controlledAgent({
    attachments: options.page?.sessionAttachments || [],
    revision: options.page?.sessionRevision || 0,
    prompt: call => {
      prompts.push(call);
      const id = call.headers[submissionHeader];
      submissions.push(id);
      return options.prompt ? options.prompt(call, prompts.length, id) : reply(503, { error: "unknown" });
    },
    ticket: () => reply(503, { error: "unavailable" })
  });
  const page = await servicesPage({
    noAgent: false,
    attachmentsEnabled: true,
    ...options.page,
    apiFetch: agent.apiFetch,
    apiEventSource: agent.apiEventSource
  });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  return { ...page, agent, prompts, submissions, saved };
}

async function addDraftFile(page, name = "new.txt") {
  const input = page.byId("modify-file-input");
  input.files = [new File(["hello"], name, { type: "text/plain" })];
  await input.dispatchEvent({ type: "change" });
}

function requestOf(call) {
  return JSON.parse(call.body.get("request"));
}

function promptBodyOf(call) {
  return typeof call.body === "string" ? JSON.parse(call.body) : requestOf(call);
}

test("a held direct saved-file send clears its unchanged draft and warning on late acceptance", async () => {
  const page = await lateAcceptancePage({
    page: { sessionAttachments: [{ id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 }],
      sessionRevision: 2 }
  });
  await page.document.dispatchEvent({
    type: "jigsmith:agent-session-changed",
    detail: { sessionId: "session-1", previousSessionId: null }
  });
  page.byId("modify-request").value = "Use the saved notes";
  const held = await page.services.composer.sendDraft();
  assert.equal(held.kind, "held");
  assert.equal(page.byId("modify-request").value, "Use the saved notes");
  assert.match(page.byId("modify-draft-status").textContent, /may not have reached/);

  const id = page.submissions[0];
  assert.ok(id);
  page.agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "Use the saved notes" }], timestamp: 1 },
    submission_id: id });
  page.agent.latest().emit({ type: "agent_settled", submission_id: id });
  await flush();
  assert.equal(page.byId("modify-request").value, "", "the unchanged draft clears once accepted");
  assert.equal(page.byId("modify-draft-status").textContent, "");
  const notices = page.byId("messages").children
    .filter(node => node.classList?.contains("modify-message-notice"))
    .map(node => node.textContent);
  assert.equal(notices.some(text => /may not have reached/.test(text)), false,
    "the warning is taken back too");

  const again = await page.services.composer.sendDraft();
  assert.equal(again.kind, "skipped");
  assert.equal(page.prompts.length, 1, "an unchanged send cannot post a duplicate request");
  page.services.dispose();
});

test("a held direct upload clears its files and warning on late acceptance without duplicate callbacks", async () => {
  const page = await lateAcceptancePage();
  await addDraftFile(page, "notes.txt");
  page.byId("modify-request").value = "Use the uploaded notes";
  const held = await page.services.composer.sendDraft();
  assert.equal(held.kind, "held");
  assert.equal(page.services.composer.hasDraftAttachments(), true);
  assert.match(page.byId("modify-draft-status").textContent, /may not have reached/);

  const id = page.submissions[0];
  page.agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "Use the uploaded notes" }], timestamp: 1 },
    submission_id: id });
  page.agent.latest().emit({ type: "agent_settled", submission_id: id });
  await flush();
  assert.equal(page.byId("modify-request").value, "");
  assert.equal(page.services.composer.hasDraftAttachments(), false);
  assert.equal(page.byId("modify-attachment-list").children.length, 0);
  assert.equal(page.byId("modify-draft-status").textContent, "");
  // Later replay of the same acceptance cannot clear the next draft.
  page.byId("modify-request").value = "A new change";
  page.agent.latest().emit({ type: "agent_settled", submission_id: id });
  await flush();
  assert.equal(page.byId("modify-request").value, "A new change");
  page.services.dispose();
});

test("a held direct draft edited after its send keeps the edits, new files and marks on late acceptance", async () => {
  const page = await lateAcceptancePage({
    prompt: (call, count) => count === 1 ? reply(503, { error: "unknown" }) : reply(202, {})
  });
  await addDraftFile(page, "original.txt");
  page.byId("modify-request").value = "Original wording";
  const held = await page.services.composer.sendDraft();
  assert.equal(held.kind, "held");

  page.byId("modify-request").value = "Edited wording";
  await addDraftFile(page, "added.txt");
  page.services.composer.setMarks({ generation: 3, versionSeq: 7, resolving: false,
    marks: [{ id: "m-new", number: 1, generation: 3, versionSeq: 7, gesture: "arrow",
      rect: { x: 1, y: 2, width: 3, height: 4 }, elements: [], detached: false }] });

  const id = page.submissions[0];
  page.agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "Original wording" }], timestamp: 1 },
    submission_id: id });
  page.agent.latest().emit({ type: "agent_settled", submission_id: id });
  await flush();
  assert.equal(page.byId("modify-request").value, "Edited wording", "the edit is preserved");
  assert.equal(page.services.composer.hasDraftAttachments(), true);
  assert.equal(page.byId("modify-draft-status").textContent, "",
    "the old request's uncertainty warning is cleared");

  // The pen's marks are outside this integration fixture; admit the preserved
  // mark state so the next send can show it travelled.
  page.services.outcome.beforeSend = async () => ({ headSeq: 7, frameCurrent: true });
  const accepted = await page.services.composer.sendDraft();
  assert.equal(accepted.kind, "accepted");
  assert.equal(page.prompts.length, 2);
  assert.notEqual(page.submissions[1], id, "the edited draft is a new intent");
  const request = requestOf(page.prompts[1]);
  assert.equal(request.message, "Edited wording");
  assert.equal(request.attachments.length, 2,
    "both the original and newly added files stay in the edited draft");
  assert.equal(request.snippets.length, 1, "the added mark stays in the edited draft");
  assert.match(request.snippets[0], /"mark":1/);
  assert.equal(page.byId("modify-request").value, "");
  page.services.dispose();
});

function textOf(node) {
  let out = String(node?.textContent || "");
  for (const child of node?.children || []) out += " " + textOf(child);
  return out.replace(/\s+/g, " ").trim();
}

const settleServices = async () => { for (let i = 0; i < 12; i++) await flush(); };

for (const edited of [false, true]) {
  test(`restoring an uncertain queued file draft ${edited ? "keeps edits" : "clears its unchanged copy"} on late acceptance`, async () => {
    const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
    const prompts = [];
    const agent = controlledAgent({
      attachments: [], revision: 0,
      prompt: call => {
        prompts.push(call);
        if (prompts.length === 2) return reply(503, { error: "unknown" });
        return reply(202, {});
      },
      ticket: call => new URLSearchParams(call.query).get("submission_id")
        ? reply(503, { error: "unavailable" }) : reply(201, { sse_ticket: "ticket-2" })
    });
    const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
      apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
    assert.equal(await page.services.session.prepare(), true);
    await flush();
    page.byId("modify-request").value = "First turn";
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await flush();
    assert.equal(page.services.reuseAttachments("session-1", saved), true);
    page.byId("modify-request").value = "Follow-up with saved";
    assert.equal((await page.services.composer.sendDraft()).kind, "queued");

    agent.latest().emit({ type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "First turn" }], timestamp: 1 } });
    agent.latest().emit({ type: "agent_settled" });
    await settleServices();
    assert.equal(prompts.length, 2);
    const id = prompts[1].headers[submissionHeader];
    assert.ok(id);
    assert.equal(page.byId("modify-queue").hidden, false);
    assert.match(page.byId("modify-queue-status").textContent, /may not have reached/);

    page.byId("modify-queue-restore").click();
    assert.equal(page.byId("modify-queue").hidden, true);
    assert.equal(page.byId("modify-request").value, "Follow-up with saved");
    assert.equal(page.services.composer.hasDraftAttachments(), true);
    if (edited) page.byId("modify-request").value = "Edited follow-up";

    agent.latest().emit({ type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "Follow-up with saved" }], timestamp: 2 },
      submission_id: id });
    agent.latest().emit({ type: "agent_settled", submission_id: id });
    await settleServices();

    if (!edited) {
      assert.equal(page.byId("modify-request").value, "", "the unchanged restored draft clears once");
      assert.equal(page.services.composer.hasDraftAttachments(), false);
      assert.equal(page.byId("modify-draft-status").textContent, "");
      assert.equal((await page.services.composer.sendDraft()).kind, "skipped");
      assert.equal(prompts.length, 2, "a restored draft cannot be sent again after its acceptance");
    } else {
      assert.equal(page.byId("modify-request").value, "Edited follow-up", "the edit stays with the person");
      assert.equal(page.services.composer.hasDraftAttachments(), true);
      assert.equal(page.byId("modify-draft-status").textContent, "",
        "the old request's uncertainty warning is cleared");
      assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
      assert.equal(prompts.length, 3);
      assert.notEqual(prompts[2].headers[submissionHeader], id, "the edited draft is a new intent");
      const request = promptBodyOf(prompts[2]);
      assert.equal(request.message, "Edited follow-up");
      assert.equal(request.attachments.map(item => item.id).join(","), saved.id);
    }
    page.services.dispose();
  });
}

function processLossAgent({ firstAttachments = [], failPrompt }) {
  let creates = 0;
  const prompts = [];
  const agent = controlledAgent({
    prompt: call => {
      prompts.push(call);
      return prompts.length === failPrompt ? Promise.reject(new Error("network down")) : reply(202, {});
    },
    ticket: call => new URLSearchParams(call.query).get("submission_id")
      ? reply(409, { process_lost: true, durable: false })
      : reply(201, { sse_ticket: "ticket-2" }),
    create: () => {
      creates++;
      return reply(201, {
        id: "session-" + creates, artifact_id: "art-1",
        sse_ticket: "ticket-" + creates, stream_id: "stream-" + creates,
        attachments: creates === 1 ? firstAttachments : [],
        attachment_revision: creates === 1 && firstAttachments.length ? 1 : 0,
        private_state: false, privacy_revision: 0
      });
    }
  });
  return { agent, prompts, creates: () => creates };
}

for (const scenario of [
  { label: "an implicit active saved file", firstAttachments: true, explicit: false, local: false },
  { label: "an explicitly reused saved file", firstAttachments: false, explicit: true, local: false },
  { label: "a mixed saved and local draft", firstAttachments: false, explicit: true, local: true },
]) {
  test(`non-durable process loss keeps ${scenario.label} unavailable across a new session until removed`, async () => {
    const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
    const { agent, prompts, creates } = processLossAgent({
      firstAttachments: scenario.firstAttachments ? [saved] : [],
      failPrompt: 1
    });
    const apiFetch = async (url, options = {}) => {
      const [route] = String(url).split("?");
      if (route.endsWith("/privacy") && options.method === "PUT") {
        return reply(200, { private_state: false, privacy_revision: 0 });
      }
      return agent.apiFetch(url, options);
    };
    const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
      apiFetch, apiEventSource: agent.apiEventSource });
    assert.equal(await page.services.session.prepare(), true);
    await flush();
    await page.document.dispatchEvent({
      type: "jigsmith:agent-session-changed",
      detail: { sessionId: "session-1", previousSessionId: null }
    });
    if (scenario.explicit) assert.equal(page.services.reuseAttachments("session-1", saved), true);
    page.byId("modify-request").value = "Use the files";
    if (scenario.local) {
      await addDraftFile(page, "local.txt");
      page.byId("modify-request").value = "Use the files";
    }
    const held = await page.services.composer.sendDraft();
    await settleServices();
    assert.equal(held.kind, "held");
    assert.equal(prompts.length, 1);
    assert.equal(page.byId("modify-request").value, "Use the files");
    assert.match(page.byId("modify-draft-status").textContent, /may not have reached/);
    const list = page.byId("modify-attachment-list");
    assert.equal(list.children.length, scenario.local ? 2 : 1);
    assert.match(list.children[0].className, /is-unavailable/);
    assert.match(textOf(list.children[0]), /Unavailable/);
    if (scenario.local) {
      assert.doesNotMatch(list.children[1].className, /is-unavailable/);
      assert.match(textOf(list.children[1]), /local\.txt/);
    }
    assert.equal(page.byId("modify-send").disabled, true);
    page.byId("modify-request").value = "Edited after loss";
    const blocked = await page.services.composer.sendDraft();
    assert.equal(blocked.kind, "rejected");
    assert.match(blocked.message, /no longer available/);
    assert.equal(prompts.length, 1, "no text-only or partial-file resend leaves");

    page.byId("modify-private-toggle").click();
    await settleServices();
    assert.equal(creates(), 2, "the replacement session reset attachment state");
    assert.equal(page.byId("modify-attachment-list").children.length, scenario.local ? 2 : 1,
      "the unavailable file survives the replacement session reset");
    assert.match(page.byId("modify-attachment-list").children[0].className, /is-unavailable/);
    assert.equal(page.byId("modify-send").disabled, true);
    assert.equal((await page.services.composer.sendDraft()).kind, "rejected");
    assert.equal(prompts.length, 1);

    await page.byId("modify-attachment-list").children[0].children.at(-1).click();
    assert.equal(page.byId("modify-send").disabled, false);
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    assert.equal(prompts.length, 2);
    const request = typeof prompts[1].body === "string"
      ? JSON.parse(prompts[1].body) : promptBodyOf(prompts[1]);
    assert.equal(request.message, "Edited after loss");
    if (scenario.local) {
      assert.equal(prompts[1].body.getAll("files").map(file => file.name).join(","), "local.txt");
      assert.equal(request.attachments.map(item => item.file).join(","), "0");
    } else {
      assert.equal(typeof prompts[1].body, "string", "explicit removal permits the edited text alone");
      assert.equal(request.attachments, undefined);
    }
    page.services.dispose();
  });
}

test("a restored queued mixed file draft keeps saved files unavailable after non-durable process loss", async () => {
  const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
  const { agent, prompts } = processLossAgent({ firstAttachments: [], failPrompt: 2 });
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  page.byId("modify-request").value = "First turn";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  assert.equal(page.services.reuseAttachments("session-1", saved), true);
  await addDraftFile(page, "local.txt");
  page.byId("modify-request").value = "Queued mixed";
  assert.equal((await page.services.composer.sendDraft()).kind, "queued");

  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "First turn" }], timestamp: 1 } });
  agent.latest().emit({ type: "agent_settled" });
  await settleServices();
  assert.equal(prompts.length, 2);
  assert.equal(page.byId("modify-queue").hidden, false);
  assert.equal(page.byId("modify-queue-restore").hidden, false);
  assert.equal(page.byId("modify-queue-send").hidden, true);
  page.byId("modify-queue-restore").click();
  assert.equal(page.byId("modify-queue").hidden, true);
  assert.equal(page.byId("modify-request").value, "Queued mixed");
  const list = page.byId("modify-attachment-list");
  assert.equal(list.children.length, 2);
  assert.match(list.children[0].className, /is-unavailable/);
  assert.doesNotMatch(list.children[1].className, /is-unavailable/);
  page.byId("modify-request").value = "Edited restored";
  assert.equal((await page.services.composer.sendDraft()).kind, "rejected");
  assert.equal(prompts.length, 2);
  await list.children[0].children.at(-1).click();
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  assert.equal(prompts.length, 3);
  assert.equal(promptBodyOf(prompts[2]).message, "Edited restored");
  assert.equal(prompts[2].body.getAll("files").map(file => file.name).join(","), "local.txt");
  page.services.dispose();
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}


test("a queued upload retry waits for a pending failed privacy change and keeps its frozen request", async () => {
  let promptCalls = 0;
  const prompts = [];
  const privacyPut = deferred();
  const agent = controlledAgent({
    prompt: call => {
      promptCalls++;
      prompts.push(call);
      if (promptCalls === 1) return reply(202, {});
      if (promptCalls === 2) return Promise.reject(new Error("network down"));
      return reply(202, {});
    },
    ticket: call => new URLSearchParams(call.query).get("submission_id")
      ? reply(503, { error: "unavailable" }) : reply(201, { sse_ticket: "ticket-2" })
  });
  const apiFetch = async (url, options = {}) => {
    const [route] = String(url).split("?");
    if (route.endsWith("/privacy")) {
      if (options.method === "PUT") return privacyPut.promise;
      return Promise.reject(new Error("network down"));
    }
    return agent.apiFetch(url, options);
  };
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  page.byId("modify-request").value = "First turn";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  await addDraftFile(page, "notes.txt");
  page.byId("modify-request").value = "Uploaded change";
  assert.equal((await page.services.composer.sendDraft()).kind, "queued");
  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: "First turn", timestamp: 1 } });
  agent.latest().emit({ type: "agent_settled" });
  await settleServices();
  assert.equal(prompts.length, 2);
  const oldId = prompts[1].headers[submissionHeader];
  assert.ok(oldId);
  assert.equal(promptBodyOf(prompts[1]).expect_private_state, false);
  assert.equal(page.byId("modify-queue").hidden, false);

  const toggling = page.byId("modify-private-toggle").click();
  await flush();
  assert.equal(page.services.privacy.intended, true, "a pending Private press means private");
  const retrying = page.byId("modify-queue-send").click();
  await flush();
  assert.equal(prompts.length, 2, "the retry waits for the privacy change to settle");
  privacyPut.reject(new Error("network down"));
  await toggling;
  await retrying;
  await settleServices();
  assert.equal(page.services.privacy.intended, true, "a failed change leaves the safe Private intent");
  assert.equal(prompts.length, 2, "no frozen request under the old privacy leaves");
  assert.match(page.byId("modify-queue-status").textContent, /private mode changed/);
  assert.equal(page.byId("modify-queue-send").hidden, true);
  assert.equal(page.byId("modify-queue-restore").hidden, false);

  await page.byId("modify-queue-restore").click();
  assert.equal(page.services.composer.hasDraftAttachments(), true);
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await settleServices();
  assert.equal(prompts.length, 3);
  assert.notEqual(prompts[2].headers[submissionHeader], oldId,
    "only the explicit reviewed send starts a new intent");
  assert.equal(promptBodyOf(prompts[2]).expect_private_state, true);
  assert.equal(prompts[2].body.getAll("files")[0].name, "notes.txt");
  page.services.dispose();
});

test("a restored queued mixed draft keeps its saved file unavailable across a replacement session", async () => {
  const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
  const { agent, prompts, creates } = processLossAgent({ firstAttachments: [], failPrompt: 2 });
  const apiFetch = async (url, options = {}) => {
    const [route] = String(url).split("?");
    if (route.endsWith("/privacy")) {
      const privateState = options.method === "PUT" ? JSON.parse(options.body).private_state : true;
      return reply(200, { private_state: privateState, privacy_revision: 1 });
    }
    return agent.apiFetch(url, options);
  };
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  page.byId("modify-request").value = "First turn";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  assert.equal(page.services.reuseAttachments("session-1", saved), true);
  await addDraftFile(page, "local.txt");
  page.byId("modify-request").value = "Queued mixed";
  assert.equal((await page.services.composer.sendDraft()).kind, "queued");
  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: "First turn", timestamp: 1 } });
  agent.latest().emit({ type: "agent_settled" });
  await settleServices();
  assert.equal(prompts.length, 2);
  await page.byId("modify-queue-restore").click();
  const list = page.byId("modify-attachment-list");
  assert.equal(list.children.length, 2);
  assert.match(list.children[0].className, /is-unavailable/);
  assert.doesNotMatch(list.children[1].className, /is-unavailable/);
  page.byId("modify-request").value = "Edited restored";

  await page.byId("modify-private-toggle").click();
  await settleServices();
  assert.equal(creates(), 2, "Private opens the replacement session");
  assert.equal(list.children.length, 2, "the saved and local files survive the reset");
  assert.match(list.children[0].className, /is-unavailable/,
    "cached metadata and the session reset never drop the unavailable saved file");
  assert.doesNotMatch(list.children[1].className, /is-unavailable/);
  assert.equal(page.byId("modify-send").disabled, true);
  const blocked = await page.services.composer.sendDraft();
  assert.equal(blocked.kind, "rejected");
  assert.match(blocked.message, /no longer available/);
  assert.equal(prompts.length, 2, "no partial upload of only the local file leaves");

  await list.children[0].children.at(-1).click();
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await settleServices();
  assert.equal(prompts.length, 3);
  assert.equal(promptBodyOf(prompts[2]).message, "Edited restored");
  assert.equal(prompts[2].body.getAll("files").map(file => file.name).join(","), "local.txt");
  page.services.dispose();
});

test("a paused waiter recovers an uncertain upload, keeps edits and never posts a duplicate", async () => {
  let firstId = "";
  let paused = false;
  let historyOpened = 0;
  const prompts = [];
  const agent = controlledAgent({
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        historyOpened++;
        return reply(200, {
          id: "session-1", stream_id: "stream-1", private_state: false, privacy_revision: 0,
          paused_question: {
            request_id: "q1", submission_id: firstId,
            prompt: { message: "Change with file", images: [], snippets: [],
              attachment_review_required: true },
            html: "<form></form>", head: 7
          }
        });
      }
      return reply(201, { id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-1",
        stream_id: "stream-1", attachments: [], attachment_revision: 0,
        private_state: false, privacy_revision: 0 });
    },
    prompt: call => {
      prompts.push(call);
      return prompts.length === 1
        ? Promise.reject(new Error("network down"))
        : reply(202, {});
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get("submission_id");
      if (!submissionId) return reply(201, { sse_ticket: "ticket-2" });
      if (!firstId) firstId = submissionId;
      if (paused) {
        return reply(404, { code: "question_paused", stream_id: "stream-1", request_id: "q1",
          submission_id: firstId });
      }
      return reply(201, { sse_ticket: "ticket-2", stream_id: "stream-1", running: false,
        stream_sequence: 0, submission: { id: submissionId, status: "unknown", sequence: 0 } });
    }
  });
  const swaps = [];
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    htmx: { swap(args) { swaps.push(args); } },
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  await addDraftFile(page, "notes.txt");
  page.byId("modify-request").value = "Change with file";
  assert.equal((await page.services.composer.sendDraft()).kind, "held");
  assert.equal(prompts.length, 1);
  page.byId("modify-request").value = "Edited while uncertain";
  await addDraftFile(page, "second.txt");
  paused = true;
  agent.latest().onerror?.();
  await new Promise(resolve => setTimeout(resolve, 1200));
  await settleServices();
  assert.equal(historyOpened, 1, "the matching paused waiter restores its History question");
  assert.equal(swaps.at(-1)?.text, "<form></form>");
  assert.equal(page.byId("modify-request").value, "Edited while uncertain",
    "recovering acceptance clears only the unchanged copy");
  assert.equal(page.services.composer.hasDraftAttachments(), true);
  assert.equal(page.byId("modify-draft-status").textContent, "");
  assert.equal(prompts.length, 1, "the recovered upload is never posted a second time");
  page.services.outcome.beforeSend = async () => ({ headSeq: 7, frameCurrent: true });
  const next = await page.services.composer.sendDraft();
  assert.equal(next.kind, "held", "a pending paused question holds the edited draft");
  assert.equal(prompts.length, 1);

  const originalGet = page.document.getElementById;
  page.document.getElementById = id => id === "agent-interaction-q1"
    ? { querySelector: selector => selector === "form" ? {} : null }
    : originalGet(id);
  const detail = { sessionId: "session-1", streamId: "stream-1", requestId: "q1",
    questions: [{ id: "title", question: "Which title?" }],
    responseBody: { action: "message", message: "My answer" } };
  await page.document.dispatchEvent(new CustomEvent("jigsmith:resume-question", { detail }));
  const answered = await detail.response;
  assert.equal(answered.retired, true);
  assert.equal(page.byId("modify-queue").hidden, false);
  await page.byId("modify-queue-restore").click();
  assert.equal(page.byId("modify-request").value, "Edited while uncertain",
    "a reviewed question cannot overwrite later edits under the interrupted id");
  assert.equal(page.byId("modify-attachment-list").children.length, 2,
    "the edited draft keeps both its files");
  assert.equal(page.byId("modify-queue").hidden, false,
    "the reviewed question stays waiting while the composer is occupied");

  const list = page.byId("modify-attachment-list");
  while (list.children.length) await list.children[0].children.at(-1).click();
  page.byId("modify-request").value = "";
  await page.byId("modify-queue-restore").click();
  assert.equal(page.byId("modify-queue").hidden, true);
  assert.match(page.byId("modify-request").value, /Change with file/);
  assert.match(page.byId("modify-request").value, /My answer/);
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await settleServices();
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[1].headers[submissionHeader], firstId,
    "the explicitly restored reviewed question is a new intent");
  assert.equal(prompts[1].body.getAll("files").map(file => file.name).join(","), "notes.txt");
  page.services.dispose();
});

// --- R13 regressions: involuntary resets preserve unsent saved selections ----

async function savedSessionPage({ prompt, ticket } = {}) {
  const saved = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };
  const prompts = [];
  let creates = 0;
  const agent = controlledAgent({
    create: () => {
      creates++;
      return reply(201, {
        id: "session-" + creates, artifact_id: "art-1",
        sse_ticket: "ticket-" + creates, stream_id: "stream-" + creates,
        attachments: creates === 1 ? [saved] : [],
        attachment_revision: creates === 1 ? 1 : 0,
        private_state: false, privacy_revision: 0
      });
    },
    prompt: call => {
      prompts.push(call);
      if (prompts.length === 1) return reply(202, {});
      return prompt ? prompt(call, prompts.length) : reply(202, {});
    },
    ticket: call => ticket ? ticket(call) : reply(201, { sse_ticket: "ticket-2" })
  });
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  await page.document.dispatchEvent({
    type: "jigsmith:agent-session-changed",
    detail: { sessionId: "session-1", previousSessionId: null }
  });
  page.byId("modify-request").value = "First turn";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  const firstId = prompts[0].headers[submissionHeader];
  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "First turn" }], timestamp: 1 },
    attachments: [saved], attachment_revision: 1,
    ...(firstId ? { submission_id: firstId } : {}) });
  agent.latest().emit({ type: "agent_settled", ...(firstId ? { submission_id: firstId } : {}) });
  await settleServices();
  return { page, agent, prompts, saved };
}

function pendingSubmissionTicket(call) {
  const query = new URLSearchParams(call.query);
  const submissionId = query.get("submission_id");
  if (!submissionId) return reply(201, { sse_ticket: "ticket-2" });
  return reply(201, { sse_ticket: "ticket-2", stream_id: "stream-1", running: false,
    stream_sequence: 0, submission: { id: submissionId, status: "pending", sequence: 0 } });
}

const savedSelectionScenarios = [
  { label: "an inherited saved file", explicit: false, local: false },
  { label: "an explicitly reused saved file", explicit: true, local: false },
  { label: "a mixed explicit saved and local draft", explicit: true, local: true },
];

for (const scenario of savedSelectionScenarios) {
  test(`idle process loss keeps ${scenario.label} unavailable until resolved`, async () => {
    const { page, agent, prompts, saved } = await savedSessionPage();
    if (scenario.explicit) {
      assert.equal(page.services.reuseAttachments("session-1", saved), true);
    }
    page.byId("modify-request").value = "Unsent words";
    if (scenario.local) {
      await addDraftFile(page, "local.txt");
      page.byId("modify-request").value = "Unsent words";
    }
    agent.latest().emit({ type: "jigsmith_session_closed" });
    await settleServices();

    const list = page.byId("modify-attachment-list");
    assert.equal(list.children.length, scenario.local ? 2 : 1);
    assert.match(list.children[0].className, /is-unavailable/);
    assert.match(textOf(list.children[0]), /Unavailable/);
    if (scenario.local) {
      assert.doesNotMatch(list.children[1].className, /is-unavailable/);
      assert.match(textOf(list.children[1]), /local\.txt/);
    }
    assert.equal(page.byId("modify-request").value, "Unsent words");
    assert.equal(page.byId("modify-send").disabled, true);
    const blocked = await page.services.composer.sendDraft();
    assert.equal(blocked.kind, "rejected");
    assert.match(blocked.message, /no longer available/);
    assert.equal(prompts.length, 1, "no text-only or partial send leaves");

    await list.children[0].children.at(-1).click();
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await settleServices();
    assert.equal(prompts.length, 2);
    assert.equal(promptBodyOf(prompts[1]).message, "Unsent words");
    if (scenario.local) {
      assert.equal(prompts[1].body.getAll("files").map(file => file.name).join(","), "local.txt");
      assert.equal(promptBodyOf(prompts[1]).attachments.map(item => item.file).join(","), "0");
    } else {
      assert.equal(typeof prompts[1].body, "string");
      assert.equal(promptBodyOf(prompts[1]).attachments, undefined);
    }
    page.services.dispose();
  });
}

for (const explicit of [false, true]) {
  test(`durable process loss clears an unchanged ${explicit ? "explicit" : "inherited"} saved-file follow-up`, async () => {
    let durable = false;
    const { page, agent, prompts, saved } = await savedSessionPage({
      prompt: (call, count) => count === 2 ? reply(503, { error: "unavailable" }) : reply(202, {}),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (!query.get("submission_id")) return reply(201, { sse_ticket: "ticket-2" });
        return durable
          ? reply(409, { process_lost: true, durable: true })
          : pendingSubmissionTicket(call);
      }
    });
    if (explicit) assert.equal(page.services.reuseAttachments("session-1", saved), true);
    page.byId("modify-request").value = "Follow-up";
    assert.equal((await page.services.composer.sendDraft()).kind, "held");
    assert.equal(prompts.length, 2);
    assert.equal(page.byId("modify-request").value, "Follow-up");
    assert.equal(page.byId("modify-attachment-list").children.length, 1);

    durable = true;
    agent.latest().emit({ type: "jigsmith_session_closed" });
    await settleServices();

    assert.equal(page.byId("modify-request").value, "", "the unchanged accepted draft clears once");
    assert.equal(page.byId("modify-attachment-list").children.length, 0);
    assert.equal(page.byId("modify-draft-status").textContent, "");
    assert.equal((await page.services.composer.sendDraft()).kind, "skipped");
    assert.equal(prompts.length, 2, "no duplicate text-only send reaches a new session");
    page.services.dispose();
  });
}

for (const scenario of savedSelectionScenarios) {
  test(`durable process loss with later edits keeps ${scenario.label} unavailable`, async () => {
    let durable = false;
    const { page, agent, prompts, saved } = await savedSessionPage({
      prompt: (call, count) => count === 2 ? reply(503, { error: "unavailable" }) : reply(202, {}),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (!query.get("submission_id")) return reply(201, { sse_ticket: "ticket-2" });
        return durable
          ? reply(409, { process_lost: true, durable: true })
          : pendingSubmissionTicket(call);
      }
    });
    if (scenario.explicit) assert.equal(page.services.reuseAttachments("session-1", saved), true);
    page.byId("modify-request").value = "Follow-up";
    assert.equal((await page.services.composer.sendDraft()).kind, "held");
    assert.equal(prompts.length, 2);
    const followUpId = prompts[1].headers[submissionHeader];
    page.byId("modify-request").value = "Edited after sending";
    if (scenario.local) {
      await addDraftFile(page, "local.txt");
      page.byId("modify-request").value = "Edited after sending";
    }

    durable = true;
    agent.latest().emit({ type: "jigsmith_session_closed" });
    await settleServices();

    const list = page.byId("modify-attachment-list");
    assert.equal(page.byId("modify-request").value, "Edited after sending",
      "the later edit stays with the person");
    assert.equal(list.children.length, scenario.local ? 2 : 1);
    assert.match(list.children[0].className, /is-unavailable/);
    assert.match(textOf(list.children[0]), /Unavailable/);
    if (scenario.local) {
      assert.doesNotMatch(list.children[1].className, /is-unavailable/);
      assert.match(textOf(list.children[1]), /local\.txt/);
    }
    assert.equal(page.byId("modify-send").disabled, true);
    const blocked = await page.services.composer.sendDraft();
    assert.equal(blocked.kind, "rejected");
    assert.match(blocked.message, /no longer available/);
    assert.equal(prompts.length, 2);

    await list.children[0].children.at(-1).click();
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await settleServices();
    assert.equal(prompts.length, 3);
    assert.notEqual(prompts[2].headers[submissionHeader], followUpId,
      "the edited draft is a new submission intent");
    assert.equal(promptBodyOf(prompts[2]).message, "Edited after sending");
    if (scenario.local) {
      assert.equal(prompts[2].body.getAll("files").map(file => file.name).join(","), "local.txt");
      assert.equal(promptBodyOf(prompts[2]).attachments.map(item => item.file).join(","), "0");
    } else {
      assert.equal(typeof prompts[2].body, "string");
      assert.equal(promptBodyOf(prompts[2]).attachments, undefined);
    }
    page.services.dispose();
  });
}

// --- R14 regressions: every involuntary reset preserves unsent saved files --

const resetSavedFile = { id: "att-saved", name: "notes.txt", mime_type: "text/plain", size: 5 };

function resetAgent({ prompt, ticket, create } = {}) {
  let creates = 0;
  const prompts = [];
  const agent = controlledAgent({
    create: call => {
      if (create) return create(call, ++creates);
      creates++;
      return reply(201, {
        id: "session-" + creates, artifact_id: "art-1",
        sse_ticket: "ticket-" + creates, stream_id: "stream-" + creates,
        attachments: creates === 1 ? [resetSavedFile] : [],
        attachment_revision: creates === 1 ? 1 : 0,
        private_state: false, privacy_revision: 0
      });
    },
    prompt: call => {
      prompts.push(call);
      return prompt ? prompt(call, prompts.length) : reply(202, {});
    },
    ticket: call => ticket ? ticket(call) : reply(201, { sse_ticket: "ticket-2" })
  });
  return { agent, prompts, creates: () => creates };
}

async function prepareResetPage(options = {}) {
  const { agent, prompts } = resetAgent(options);
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  await page.document.dispatchEvent({
    type: "jigsmith:agent-session-changed",
    detail: { sessionId: "session-1", previousSessionId: null }
  });
  return { page, agent, prompts };
}

async function attachedResetPage(options = {}) {
  const { agent, prompts } = resetAgent(options);
  const page = await servicesPage({ noAgent: false, attachmentsEnabled: true,
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource });
  assert.equal(await page.services.session.attachExisting("session-1", { reloaded: true }).then(result => result.kind),
    "attached");
  await settleServices();
  return { page, agent, prompts };
}

test("a durable reconnect with no new draft does not hold the accepted saved file", async () => {
  const { page, agent, prompts } = await prepareResetPage({
    ticket: call => new URLSearchParams(call.query).get("submission_id")
      ? reply(409, { process_lost: true, durable: true }) : reply(201, { sse_ticket: "ticket-2" })
  });
  page.byId("modify-request").value = "Accepted A";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  agent.latest().emit({ type: "jigsmith_session_closed" });
  await settleServices();
  assert.equal(page.byId("modify-request").value, "");
  assert.equal(page.byId("modify-attachment-list").children.length, 0,
    "an empty accepted draft does not turn its files into blockers");
  assert.equal(page.byId("modify-draft-status").textContent, "");
  assert.equal((await page.services.composer.sendDraft()).kind, "skipped");
  assert.equal(prompts.length, 1, "the accepted turn is never submitted again");
  page.services.dispose();
});

for (const scenario of savedSelectionScenarios) {
  test(`durable reconnect after accepted A keeps ${scenario.label} on unsent B`, async () => {
    const { page, agent, prompts } = await prepareResetPage({
      ticket: call => new URLSearchParams(call.query).get("submission_id")
        ? reply(409, { process_lost: true, durable: true })
        : reply(201, { sse_ticket: "ticket-2" })
    });
    page.byId("modify-request").value = "Accepted A";
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await flush();
    const firstId = prompts[0].headers[submissionHeader];
    assert.ok(firstId);
    assert.equal(page.byId("modify-request").value, "");

    if (scenario.explicit) {
      assert.equal(page.services.reuseAttachments("session-1", resetSavedFile), true);
    }
    page.byId("modify-request").value = "Unsent B";
    if (scenario.local) {
      await addDraftFile(page, "local.txt");
      page.byId("modify-request").value = "Unsent B";
    }
    agent.latest().onerror?.();
    await new Promise(resolve => setTimeout(resolve, 1200));
    await settleServices();

    const list = page.byId("modify-attachment-list");
    assert.equal(list.children.length, scenario.local ? 2 : 1);
    assert.match(list.children[0].className, /is-unavailable/);
    assert.match(textOf(list.children[0]), /Unavailable/);
    if (scenario.local) {
      assert.doesNotMatch(list.children[1].className, /is-unavailable/);
      assert.match(textOf(list.children[1]), /local\.txt/);
    }
    assert.equal(page.byId("modify-request").value, "Unsent B");
    assert.equal(page.byId("modify-send").disabled, true);
    const blocked = await page.services.composer.sendDraft();
    assert.equal(blocked.kind, "rejected");
    assert.match(blocked.message, /no longer available/);
    assert.equal(prompts.length, 1, "no partial or duplicate submission leaves");

    await list.children[0].children.at(-1).click();
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await settleServices();
    assert.equal(prompts.length, 2);
    if (prompts[1].headers[submissionHeader]) {
      assert.notEqual(prompts[1].headers[submissionHeader], firstId,
        "the resolved draft is a new submission intent");
    }
    assert.equal(promptBodyOf(prompts[1]).message, "Unsent B");
    if (scenario.local) {
      assert.equal(prompts[1].body.getAll("files").map(file => file.name).join(","), "local.txt");
      assert.equal(promptBodyOf(prompts[1]).attachments.map(item => item.file).join(","), "0");
    } else {
      assert.equal(typeof prompts[1].body, "string");
      assert.equal(promptBodyOf(prompts[1]).attachments, undefined);
    }
    page.services.dispose();
  });
}

for (const scenario of savedSelectionScenarios) {
  test(`reloaded conversation expiry keeps ${scenario.label} on an unsent draft`, async () => {
    const { page, agent, prompts } = await attachedResetPage({
      create: () => reply(201, {
        id: "session-new", artifact_id: "art-1", sse_ticket: "ticket-new", stream_id: "stream-new",
        attachments: [], attachment_revision: 0, private_state: false, privacy_revision: 0
      }),
      ticket: () => reply(201, {
        sse_ticket: "ticket-r", stream_id: "stream-1", transcript_since: 0,
        transcript_html: "<div>Earlier</div>", running: false, stream_sequence: 1,
        attachments: [resetSavedFile], attachment_revision: 1,
        private_state: false, privacy_revision: 0
      })
    });
    if (scenario.explicit) {
      assert.equal(page.services.reuseAttachments("session-1", resetSavedFile), true);
    }
    page.byId("modify-request").value = "Unsent B";
    if (scenario.local) {
      await addDraftFile(page, "local.txt");
      page.byId("modify-request").value = "Unsent B";
    }
    agent.latest().emit({ type: "jigsmith_session_closed" });
    await settleServices();

    const list = page.byId("modify-attachment-list");
    assert.equal(list.children.length, scenario.local ? 2 : 1);
    assert.match(list.children[0].className, /is-unavailable/);
    assert.match(textOf(list.children[0]), /Unavailable/);
    if (scenario.local) {
      assert.doesNotMatch(list.children[1].className, /is-unavailable/);
      assert.match(textOf(list.children[1]), /local\.txt/);
    }
    assert.equal(page.byId("modify-request").value, "Unsent B");
    assert.equal(page.byId("modify-send").disabled, true);
    const blocked = await page.services.composer.sendDraft();
    assert.equal(blocked.kind, "rejected");
    assert.match(blocked.message, /no longer available/);
    assert.equal(prompts.length, 0, "no partial or duplicate submission leaves");

    await list.children[0].children.at(-1).click();
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await settleServices();
    assert.equal(prompts.length, 1);
    assert.equal(promptBodyOf(prompts[0]).message, "Unsent B");
    if (scenario.local) {
      assert.equal(prompts[0].body.getAll("files").map(file => file.name).join(","), "local.txt");
      assert.equal(promptBodyOf(prompts[0]).attachments.map(item => item.file).join(","), "0");
    } else {
      assert.equal(typeof prompts[0].body, "string");
      assert.equal(promptBodyOf(prompts[0]).attachments, undefined);
    }
    page.services.dispose();
  });
}

// --- R15 regression: explicit Restore replaces an empty cleared selection ----

test("explicit Restore replaces an emptied selection for a mixed queued review", async () => {
  const { page, agent, prompts } = await prepareResetPage({
    prompt: (call, count) => count === 2 ? Promise.reject(new Error("network down")) : reply(202, {}),
    ticket: call => new URLSearchParams(call.query).get("submission_id")
      ? reply(409, { process_lost: true, durable: false })
      : reply(201, { sse_ticket: "ticket-2" })
  });
  page.byId("modify-request").value = "First turn";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  const firstId = prompts[0].headers[submissionHeader];
  assert.equal(page.services.reuseAttachments("session-1", resetSavedFile), true);
  await addDraftFile(page, "local.txt");
  page.byId("modify-request").value = "Queued mixed";
  assert.equal((await page.services.composer.sendDraft()).kind, "queued");

  assert.equal(page.byId("modify-attachment-list").children.length, 1);
  await page.byId("modify-clear-attachments").click();
  assert.equal(page.byId("modify-attachment-list").children.length, 0);
  assert.equal(page.byId("modify-request").value, "");

  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "First turn" }], timestamp: 1 },
    attachments: [resetSavedFile], attachment_revision: 1, submission_id: firstId });
  agent.latest().emit({ type: "agent_settled", submission_id: firstId });
  await settleServices();
  assert.equal(prompts.length, 2);
  assert.equal(page.byId("modify-queue").hidden, false);
  assert.equal(page.byId("modify-queue-restore").hidden, false);
  assert.equal(page.byId("modify-queue-send").hidden, true);
  assert.equal(page.byId("modify-request").value, "");
  assert.equal(page.byId("modify-attachment-list").children.length, 0);

  await page.byId("modify-queue-restore").click();
  assert.equal(page.byId("modify-queue").hidden, true);
  assert.equal(page.byId("modify-request").value, "Queued mixed");
  const list = page.byId("modify-attachment-list");
  assert.equal(list.children.length, 2);
  assert.match(textOf(list.children[0]), /notes\.txt/);
  assert.match(textOf(list.children[1]), /local\.txt/);
  await list.children[0].children.at(-1).click();
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await settleServices();
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2].body.getAll("files").map(file => file.name).join(","), "local.txt");
  page.services.dispose();
});

test("explicit Restore replaces an emptied selection for a reviewed paused question", async () => {
  const { page, agent, prompts } = await prepareResetPage({
    create: (call, creates) => reply(201, {
      id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-" + creates,
      stream_id: "stream-" + creates,
      attachments: creates === 1 ? [resetSavedFile] : [],
      attachment_revision: creates === 1 ? 1 : 0,
      private_state: false, privacy_revision: 0
    })
  });
  page.byId("modify-request").value = "Change with file";
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await flush();
  const firstId = prompts[0].headers[submissionHeader];
  agent.latest().emit({ type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "Change with file" }], timestamp: 1 },
    attachments: [resetSavedFile], attachment_revision: 1, submission_id: firstId });
  const originalGet = page.document.getElementById;
  page.document.getElementById = id => id === "agent-interaction-q1"
    ? { querySelector: selector => selector === "form" ? {} : null }
    : originalGet(id);
  agent.latest().emit({ type: "jigsmith_interaction", kind: "questions", blocking: true,
    requestId: "q1", pending: true, submission_id: firstId });
  agent.latest().emit({ type: "jigsmith_question_paused", requestId: "q1" });

  assert.equal(page.byId("modify-attachment-list").children.length, 1);
  await page.byId("modify-clear-attachments").click();
  assert.equal(page.byId("modify-attachment-list").children.length, 0);
  assert.equal(page.byId("modify-request").value, "");

  const detail = { sessionId: "session-1", streamId: "stream-1", requestId: "q1",
    questions: [{ id: "title", question: "Which title?" }],
    responseBody: { action: "message", message: "My answer" } };
  await page.document.dispatchEvent(new CustomEvent("jigsmith:resume-question", { detail }));
  const result = await detail.response;
  assert.equal(result.ok, false);
  assert.equal(result.retired, true);
  assert.equal(page.byId("modify-queue").hidden, false);
  assert.equal(page.byId("modify-queue-restore").hidden, false);
  assert.equal(page.byId("modify-queue-send").hidden, true);
  assert.equal(page.byId("modify-request").value, "");
  assert.equal(page.byId("modify-attachment-list").children.length, 0);

  await page.byId("modify-queue-restore").click();
  assert.equal(page.byId("modify-queue").hidden, true);
  assert.match(page.byId("modify-request").value, /Change with file/);
  assert.match(page.byId("modify-request").value, /My answer/);
  const list = page.byId("modify-attachment-list");
  assert.equal(list.children.length, 1);
  assert.match(textOf(list.children[0]), /notes\.txt/);
  assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
  await settleServices();
  assert.equal(prompts.length, 2);
  const resent = promptBodyOf(prompts[1]);
  assert.match(resent.message, /My answer/);
  assert.deepEqual(JSON.parse(JSON.stringify(resent.attachments)), [{ id: resetSavedFile.id }]);
  page.services.dispose();
});

// --- R18 regressions: paused waiter ownership survives a retried upload -------

function testClock() {
  const timers = new Map();
  let serial = 0;
  let now = 0;
  const flushMicrotasks = async () => {
    for (let i = 0; i < 16; i++) await Promise.resolve();
  };
  return {
    setTimeout(fn, delay = 0) {
      const id = ++serial;
      timers.set(id, { fn, at: now + Math.max(0, delay) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(milliseconds = 0) {
      const target = now + milliseconds;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await flushMicrotasks();
      }
      now = Math.max(now, target);
      await flushMicrotasks();
    }
  };
}

async function pausedRetryPage({ wait, ownership, edited = false }) {
  const ticks = testClock();
  const queued = ownership === "queued";
  const retryPromptCall = queued ? 3 : 2;
  let firstId = "";
  let pausedReady = false;
  let historyOpens = 0;
  let creates = 0;
  let promptCalls = 0;
  let submissionTickets = 0;
  let settleWait;
  const retryWait = new Promise(resolve => { settleWait = resolve; });
  const prompts = [];
  const swaps = [];
  const agent = controlledAgent({
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        historyOpens++;
        return reply(200, {
          id: "session-1", stream_id: "stream-1", private_state: false, privacy_revision: 0,
          paused_question: {
            request_id: "q1", submission_id: firstId,
            prompt: { message: "Change with file", images: [], snippets: [],
              attachment_review_required: true },
            html: "<form>paused</form>", head: 7
          }
        });
      }
      if (body.idle_question_stream) {
        creates++;
        return reply(201, {
          id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-new",
          stream_id: "stream-2", attachments: [], attachment_revision: 0,
          private_state: false, privacy_revision: 0
        });
      }
      creates++;
      return reply(201, {
        id: "session-1", artifact_id: "art-1", sse_ticket: "ticket-1",
        stream_id: "stream-1", attachments: [], attachment_revision: 0,
        private_state: false, privacy_revision: 0
      });
    },
    prompt: call => {
      prompts.push(call);
      promptCalls++;
      if (queued && promptCalls === 1) return reply(202, {});
      if (wait === "prompt" && promptCalls === retryPromptCall) return retryWait;
      return Promise.reject(new Error("network down"));
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get("submission_id");
      if (!submissionId) return reply(201, { sse_ticket: "ticket-2" });
      if (!firstId) firstId = submissionId;
      submissionTickets++;
      if (pausedReady) {
        return reply(404, {
          code: "question_paused", stream_id: "stream-1", request_id: "q1",
          submission_id: firstId
        });
      }
      if (submissionTickets === 1) {
        return reply(201, {
          sse_ticket: "ticket-2", stream_id: "stream-1", running: false,
          stream_sequence: 0, submission: { id: submissionId, status: "unknown", sequence: 0 }
        });
      }
      return retryWait;
    }
  });
  const page = await servicesPage({
    noAgent: false, attachmentsEnabled: true, timers: ticks,
    htmx: { swap(args) { swaps.push(args); } },
    apiFetch: agent.apiFetch, apiEventSource: agent.apiEventSource
  });
  const originalGet = page.document.getElementById;
  page.document.getElementById = id => id === "agent-interaction-q1"
    ? { querySelector: selector => selector === "form" ? {} : null }
    : originalGet(id);
  const lastRun = () => page.runs.at(-1);
  assert.equal(await page.services.session.prepare(), true);
  await flush();
  let retry;
  if (queued) {
    page.byId("modify-request").value = "First turn";
    assert.equal((await page.services.composer.sendDraft()).kind, "accepted");
    await flush();
    await addDraftFile(page, "notes.txt");
    page.byId("modify-request").value = "Change with file";
    assert.equal((await page.services.composer.sendDraft()).kind, "queued");
    agent.latest().emit({ type: "message_end",
      message: { role: "user", content: "First turn", timestamp: 1 } });
    agent.latest().emit({ type: "agent_settled" });
    await settleServices();
    assert.equal(prompts.length, 2);
    firstId = prompts[1].headers[submissionHeader];
    assert.ok(firstId);
    assert.match(page.byId("modify-queue-status").textContent, /may not have reached/);
    agent.latest().onerror?.();
    retry = page.byId("modify-queue-send").click();
  } else {
    await addDraftFile(page, "notes.txt");
    page.byId("modify-request").value = "Change with file";
    assert.equal((await page.services.composer.sendDraft()).kind, "held");
    firstId = prompts[0].headers[submissionHeader];
    assert.ok(firstId);
    agent.latest().onerror?.();
    retry = page.services.composer.sendDraft();
  }
  await flush();
  assert.equal(prompts.length, queued ? 3 : 2);
  assert.equal(prompts[queued ? 2 : 1].headers[submissionHeader], firstId,
    "the retry keeps its original submission id");
  assert.equal(submissionTickets, wait === "prompt" ? 1 : 2,
    `the retry ${wait} is outstanding while reconnecting`);
  if (edited) page.byId("modify-request").value = "Edited after retry";
  return {
    page, agent, prompts, swaps, ticks, lastRun,
    get firstId() { return firstId; },
    get historyOpens() { return historyOpens; },
    get creates() { return creates; },
    setPausedReady() { pausedReady = true; },
    retry,
    settleWait(value) { settleWait(value); }
  };
}

for (const wait of ["prompt", "ticket"]) {
  for (const ownership of ["direct", "queued"]) {
    for (const answerTiming of ["before-lookup", "after-lookup"]) {
      for (const lookup of ["404", "timeout"]) {
        test(`a paused waiter keeps the accepted ${ownership} retry and reviewed draft with ${wait} ${lookup} ${answerTiming}`, async () => {
          const scenario = await pausedRetryPage({ wait, ownership });
          const { page, agent, prompts, swaps, ticks, lastRun, retry } = scenario;
          const queued = ownership === "queued";
          try {
            scenario.setPausedReady();
            await ticks.advance(1000);
            await settleServices();
            assert.equal(scenario.historyOpens, 1, "the matching paused waiter restores its History question");
            assert.equal(swaps.at(-1)?.text, "<form>paused</form>");
            assert.equal(lastRun().phase, "asking");
            assert.deepEqual([...lastRun().pending], ["q1"]);
            assert.equal(page.byId("modify-request").value, "",
              "the accepted original draft is released before the question");
            assert.equal(page.byId("modify-queue").hidden, true,
              "no original queued draft stays beside the question");

            const answer = async () => {
              const detail = {
                sessionId: "session-1", streamId: "stream-1", requestId: "q1",
                questions: [{ id: "title", question: "Which title?" }],
                responseBody: { action: "message", message: "My answer" }
              };
              await page.document.dispatchEvent(
                new CustomEvent("jigsmith:resume-question", { detail }));
              const result = await detail.response;
              assert.equal(result.retired, true);
              assert.equal(scenario.creates, 2, "answering restarts the paused conversation");
              assert.equal(lastRun().phase, "idle");
              assert.equal(page.byId("modify-queue").hidden, false);
              assert.match(page.byId("modify-queue-prompt").textContent, /Change with file/);
              assert.match(page.byId("modify-queue-prompt").textContent, /My answer/);
            };
            const finishWait = async () => {
              if (lookup === "404") {
                scenario.settleWait(reply(404, {
                  code: "question_paused", stream_id: "stream-1", request_id: "q1",
                  submission_id: scenario.firstId
                }));
              } else {
                await ticks.advance(wait === "prompt" ? 60000 : 10000);
              }
              await settleServices();
              const result = await retry;
              if (!queued) assert.equal(result.kind, "accepted",
                `the paused waiter acceptance outlives its ${wait}`);
              assert.equal(page.byId("modify-draft-status").textContent, "",
                "the delayed completion adds no uncertainty notice");
            };

            if (answerTiming === "before-lookup") {
              await answer();
              assert.equal(page.byId("modify-request").value, "");
              assert.equal(page.services.composer.hasDraftAttachments(), false,
                "the original files are released rather than restored beside the reviewed draft");
              assert.equal(prompts.length, queued ? 3 : 2, "answering never resends the upload");
              await finishWait();
              assert.equal(page.byId("modify-queue").hidden, false);
              assert.match(page.byId("modify-queue-prompt").textContent, /My answer/);
            } else {
              await finishWait();
              assert.equal(lastRun().phase, "asking",
                "a delayed 404 or timeout never closes the restored question");
              assert.deepEqual([...lastRun().pending], ["q1"]);
              assert.equal(page.byId("modify-stop").hidden, false);
              assert.equal(swaps.at(-1)?.text, "<form>paused</form>");
              await answer();
            }
            assert.equal(prompts.length, queued ? 3 : 2, "the same-id retry never dispatches again");
            assert.equal(page.services.composer.hasDraftAttachments(), false);
            await page.byId("modify-queue-restore").click();
            assert.equal(page.byId("modify-queue").hidden, true, "the reviewed draft restores once");
            assert.match(page.byId("modify-request").value, /Change with file/);
            assert.match(page.byId("modify-request").value, /My answer/);
            assert.equal(page.byId("modify-attachment-list").children.length, 1,
              "the reviewed draft keeps one copy of its files");
          } finally {
            page.services.dispose();
          }
        });
      }
    }
  }
}

test("a paused waiter retry preserves a newer edited draft and keeps the reviewed draft waiting", async () => {
  const scenario = await pausedRetryPage({ wait: "ticket", ownership: "direct", edited: true });
  const { page, ticks, lastRun, retry } = scenario;
  try {
    scenario.setPausedReady();
    await ticks.advance(1000);
    await settleServices();
    assert.equal(lastRun().phase, "asking");
    assert.equal(page.byId("modify-request").value, "Edited after retry",
      "matching paused ownership clears no newer edit");
    assert.equal(page.services.composer.hasDraftAttachments(), true,
      "the edited draft keeps its files");
    assert.doesNotMatch(page.byId("modify-draft-status").textContent, /may not have reached/,
      "matching paused ownership clears the old uncertainty");

    const detail = {
      sessionId: "session-1", streamId: "stream-1", requestId: "q1",
      questions: [{ id: "title", question: "Which title?" }],
      responseBody: { action: "message", message: "My answer" }
    };
    await page.document.dispatchEvent(new CustomEvent("jigsmith:resume-question", { detail }));
    assert.equal((await detail.response).retired, true);
    assert.equal(page.byId("modify-request").value, "Edited after retry");
    assert.equal(page.byId("modify-queue").hidden, false);
    assert.match(page.byId("modify-queue-prompt").textContent, /My answer/);
    await page.byId("modify-queue-restore").click();
    assert.equal(page.byId("modify-request").value, "Edited after retry",
      "restoring the reviewed question never overwrites a newer edit");
    assert.equal(page.byId("modify-queue").hidden, false,
      "the reviewed draft waits until the composer is free");

    scenario.settleWait(reply(404, {
      code: "question_paused", stream_id: "stream-1", request_id: "q1",
      submission_id: scenario.firstId
    }));
    await settleServices();
    assert.equal((await retry).kind, "accepted");
    assert.equal(page.byId("modify-request").value, "Edited after retry");
    assert.equal(page.byId("modify-queue").hidden, false);
    assert.equal(page.services.composer.hasDraftAttachments(), true);
    assert.equal(scenario.prompts.length, 2, "the same-id retry never dispatches again");
  } finally {
    page.services.dispose();
  }
});
