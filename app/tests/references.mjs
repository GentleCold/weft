import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const solid = new URL("solid.js", import.meta.resolve("solid-js"));
const { createRoot, createSignal, flush } = await import(solid);
const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { "solid-js": fileURLToPath(solid) } },
  plugins: [{
    name: "thread-catalog",
    load(id) {
      if (id.endsWith("/state/hub.ts")) return `
        import { createStore, createMemo, merge } from "solid-js";
        export const [data, change] = createStore({ machines: [], presets: [], projects: [], sessions: [], membership: 0 });
        const rows = createMemo(() => { data.membership; return [...data.sessions]; });
        export const hub = merge(data, { get sessions() { return rows(); } });
        export const sessionOf = id => hub.sessions.find(s => s.id === id);
        export const threadRevision = s => s.run_id;
      `;
      if (id.endsWith("/state/sessions.ts")) return `
        export const content = { views: {} };
        export const readTail = (id, read) => read([{body:{kind:"user",text:"local context " + id.slice(-1)}}]);
      `;
      if (id.endsWith("/lib/format.ts")) return `
        export const clockTime = () => "10:15", branchLabel = x => x;
      `;
      if (id.endsWith("/state/ui.ts")) return "export function seek() {} export function select() {}";
      if (id.endsWith("/state/thread.ts")) return "export function openNote() {}";
    },
  }],
});
after(() => vite.close());
const { hub, change } = await vite.ssrLoadModule("/src/state/hub.ts");
const { label, referenceChoices, references, crossReferences } = await vite.ssrLoadModule("/src/state/references.ts");

const id = n => n.toString(16).padStart(32, "0");

test("a flat picker tracks live access, disambiguates titles and inserts one exact identifier", () => {
  const machines = ["here", "there", "private"].map((name, i) =>
    ({ name, id: id(10 + i), os: "Linux", online: true, endpoint: { isolated: i === 2 } }));
  const row = (n, at = "here") =>
    ({ id: id(n), title: "春季", preset_id: at, project_id: at, run_id: String(n), created_at: n, updated_at: n });
  change(data => {
    data.machines = machines;
    data.projects = machines.map(({ id, name }) => ({ id: name, name: name + "-project", machine_id: id }));
    data.presets = machines.map(({ id, name }) => ({ id: name, machine_id: id, cli: "codex" }));
    data.sessions = [row(1), row(2), row(3, "there"), row(4, "private"),
      { ...row(5), archived: "past" }, { ...row(6), needs_access: true }];
  });
  flush();
  createRoot(dispose => {
    const [word, type] = createSignal("");
    const picker = referenceChoices(id(1), word);
    const options = () => picker.options().filter(o => o.icon !== "machine");
    const peers = () => picker.options().filter(o => o.icon === "machine");
    const marker = "@{machine:" + id(11) + "}";
    assert.deepEqual(peers().map(o => o.value), [marker]);
    const refs = references(marker + " @{" + id(2) + "}");
    assert.equal(label(id(1), refs[0]), "@there");
    assert.deepEqual(crossReferences(hub.sessions[0], refs.slice(0, 1)), []);
    assert.equal(crossReferences(hub.sessions[0], refs)[0].target, "2");
    assert.deepEqual(references("`" + marker + "`\n> " + marker), []);
    change(d => { d.machines[1].name = "here"; }); flush();
    assert.match(label(id(1), refs[0]), /here · /);
    change(d => { d.machines[1].name = "there"; d.machines[0].endpoint.isolated = true; }); flush();
    assert.equal(peers().length, 0);
    assert.equal(typeof crossReferences(hub.sessions[0], refs), "string");
    assert.equal(options().length, 3);
    change(d => { d.machines[0].endpoint.isolated = false; }); flush();
    assert.deepEqual(options().map(o => o.value), ["@{" + id(2) + "}", "@{" + id(3) + "}", "@{" + id(5) + "}"]);
    assert.deepEqual(options().map(o => o.group), ["here / here-project", "there / there-project", "here / here-project"]);
    assert.equal(options().at(-1).icon, "archive");
    assert.notEqual(options()[0].label, options().at(-1).label);
    const name = n => label(id(1), references("@{" + id(n) + "}")[0]);
    assert.notEqual(name(2), name(5));
    assert(!name(2).includes(id(2).slice(-8)));
    assert.match(options()[0].note, /Codex.*10:15.*local context 2/);
    change(d => { d.sessions[1].title = d.sessions[4].title = ""; });
    flush();
    assert.notEqual(name(2), name(5));
    change(d => { d.sessions[1].title = d.sessions[4].title = "春季"; });
    flush();
    change(d => {
      d.sessions.push({ ...row(7), forked_from: id(2) }, { ...row(8), forked_from: id(2) });
      d.membership++;
    });
    flush();
    const [a, b] = options();
    assert.notEqual(a.label, b.label);
    assert.notEqual(label(id(1), references(a.value)[0]), label(id(1), references(b.value)[0]));
    assert.equal(crossReferences(hub.sessions[0], references(a.value + " " + b.value)).length, 2);
    change(d => { d.sessions.splice(-2); d.membership++; });
    flush();
    type(undefined); flush();
    change(d => { d.sessions[1].worktree = "fix/stripe"; });
    flush();
    type("stripe"); flush();
    assert.equal(options().length, 1);
    assert.match(name(2), /fix\/stripe/);
    type(undefined); flush();
    change(d => {
      d.sessions[1].title = d.sessions[4].title = "春季 A long title ".repeat(10);
      d.sessions[1].worktree = "feature/summer/palette/stripe";
      d.sessions[4].worktree = "feature/winter/palette/stripe";
    });
    flush();
    type("palette"); flush();
    const [first, second] = options();
    assert.notEqual(first.label.slice(0, 16), second.label.slice(0, 16));
    assert.notEqual(name(2).slice(0, 17), name(5).slice(0, 17));
    assert.match(first.label, /stripe.*A long title/);
    type("THERE"); flush();
    const remote = references(options()[0].value);
    assert.equal(crossReferences(hub.sessions[0], remote)[0].target, "3");
    assert.equal(crossReferences(hub.sessions[0], remote)[0].collaborate, true);
    const archived = crossReferences(hub.sessions[0], references("@{" + id(5) + "}"))[0];
    assert.equal(archived.collaborate, false);
    assert.equal(archived.from, archived.to);
    change(d => { d.machines[1].online = false; }); flush();
    assert.equal(options().length, 0);
    assert.equal(typeof crossReferences(hub.sessions[0], remote), "string");
    assert.equal(peers().length, 0);
    assert.equal(typeof crossReferences(hub.sessions[0], refs), "string");
    change(d => { d.machines[1].online = true; d.sessions[2].archived = "gone"; d.membership++; });
    flush();
    assert.equal(options().length, 1);
    assert.ok(options()[0].note);
    const queued = crossReferences(hub.sessions[0], remote);
    assert.equal(queued[0].collaborate, false);
    change(d => { d.sessions[2].archived = null; d.membership++; });
    flush();
    assert.equal(queued[0].collaborate, false);
    assert.equal(crossReferences(hub.sessions[0], remote)[0].target, "3");
    type("春季"); flush();
    assert.equal(options().length, 3);
    change(d => { d.sessions[0].archived = "gone"; d.membership++; }); flush();
    assert.equal(options().length, 0);
    change(d => { d.sessions[0].archived = null; d.membership++; d.machines[0].endpoint = null; });
    flush();
    assert.equal(options().length, 0);
    dispose();
  });
});

test("retired references are inert, prose and quotations cannot add delivery grants", () => {
  const base = "@{" + id(1);
  const exact = [base + "#result}", base + "~7}"];
  const refs = references([...exact, base + "!}", "`" + base + "}`", "\n> " + base + "}"].join(" "));
  assert.deepEqual(refs, []);
  assert.deepEqual(references(base + "} " + exact.join(" ")).map(r => r.marker), [base + "}"]);
});

test("the composer offers a fresh session first, including after full-width input", async () => {
  const { completion, shortcut, slashMenu } = await vite.ssrLoadModule("/src/lib/slash.ts");
  for (const cli of ["codex", "claude", "agy"]) {
    assert.equal(completion(cli, "　／"), "/");
    assert.equal(completion(cli, " /NE"), "/ne");
    assert.equal(completion(cli, "text /"), null);
    assert.equal(completion(cli, "/tmp/file"), null);
    const menu = slashMenu(cli, [{ label: "/new", description: "native" }], []);
    assert.equal(menu[0].value, "/new");
    assert.ok(!menu.some(item => item.value === "/btw" || item.value === "/note"));
    assert.equal(menu.filter(item => item.value === "/new").length, 1);
    assert.equal(shortcut(cli, "/new").name, "new");
    assert.equal(shortcut(cli, "/reset").name, "clear");
  }
});

test("Claude omits model-only skills from manual completions", async () => {
  const { slashMenu } = await vite.ssrLoadModule("/src/lib/slash.ts");
  const skill = { name: "prepare", kind: "skill", enabled: true, user_invocable: false };
  const announced = ["/prepare", "/audit:check"].map(label => ({ label, description: "stale" }));
  announced.push({ label: "/prep", description: "alias", alias_of: "/prepare" });
  announced.push({ label: "/verify", description: "plugin alias", alias_of: "/audit:check" });
  const linked = { ...skill, aliases: ["linked"] };
  const names = [{ label: "/linked" }, { label: "/alt", alias_of: "/linked" }];
  const visible = list => slashMenu("claude", names, list).map(x => x.value).filter(v => ["/linked", "/alt"].includes(v));
  assert.deepEqual(visible([linked]), []);
  const shadowed = { ...linked, enabled: false, source: "project" };
  const winner = { ...skill, user_invocable: true, source: "user" };
  for (const list of [[winner, shadowed], [shadowed, { ...winner, source: "shared" }]]) {
    assert.deepEqual(visible(list), []);
    assert.ok(slashMenu("claude", names, list).some(x => x.value === "/prepare"));
  }
  assert.deepEqual(visible([linked, { ...skill, name: "linked", user_invocable: true }]), ["/linked", "/alt"]);
  const disabled = { kind: "plugin", name: "audit", enabled: false };
  assert.ok(!slashMenu("claude", announced, [disabled]).some(x => x.value === "/audit:check" || x.value === "/verify"));
  const replacement = { ...skill, name: "audit:check", user_invocable: true };
  assert.ok(slashMenu("claude", announced, [disabled, replacement]).some(x => x.value === "/audit:check"));
  const loading = slashMenu("claude", announced, undefined);
  assert.ok(loading.some(x => x.value === "/new"));
  assert.ok(!loading.some(x => x.value === "/prepare"));
  assert.ok(slashMenu("claude", announced, []).some(x => x.value === "/prepare"));
  const menu = slashMenu("claude", announced, [
    skill, { ...skill, name: "check", user_invocable: true }, { ...skill, name: "audit:check", source: "audit" },
  ]);
  assert.ok(!menu.some(x => x.value === "/audit:check"));
  assert.ok(!menu.some(x => x.value === "/prepare" || x.value === "/prep"));
  assert.ok(menu.some(x => x.value === "/check"));
  assert.ok(slashMenu("codex", [], [skill]).some(x => x.value === "$prepare"));
  for (const off of [{ ...skill, enabled: false }, { ...skill, disabled_by_cli: "disabled" }]) {
    assert.ok(!slashMenu("claude", announced, [off]).some(x => x.value === "/prepare" || x.value === "/prep"));
    const on = { ...skill, user_invocable: true, source: "shared" };
    for (const list of [[off, on], [on, off]]) {
      assert.ok(slashMenu("claude", announced, list).some(x => x.value === "/prepare"));
    }
  }
  for (const user_invocable of [false, true]) {
    const personal = { ...skill, user_invocable, source: "user" };
    const shared = { ...skill, user_invocable: !user_invocable, source: "shared" };
    for (const list of [[personal, shared], [shared, personal]]) {
      assert.equal(slashMenu("claude", announced, list).some(x => x.value === "/prepare"), user_invocable);
    }
  }
});

test("Antigravity keeps native skills but drops disabled announcements and their aliases", async () => {
  const { slashMenu } = await vite.ssrLoadModule("/src/lib/slash.ts");
  const announced = [{ label: "/weave" }, { label: "/loom", alias_of: "/weave" }];
  const shared = { kind: "skill", name: "weave", source: "shared", enabled: false };
  const project = { ...shared, source: "project", enabled: true, user_invocable: false };
  assert.ok(!slashMenu("agy", announced, [shared]).some(r => ["/weave", "/loom"].includes(r.value)));
  assert.equal(slashMenu("agy", announced, [project, shared]).filter(r => r.value === "/weave").length, 1);
  assert.ok(slashMenu("agy", [], [project]).some(r => r.value === "/weave"));
});

test("Antigravity effort completion uses only the active model's choices", async () => {
  const { completion, slashMenu, suggestions } = await vite.ssrLoadModule("/src/lib/slash.ts");
  assert.equal(slashMenu("agy", [], []).some(x => x.value === "/effort"), false);
  const levels = ["low", "high"];
  const menu = slashMenu("agy", [], [], levels);
  assert.ok(menu.some(x => x.value === "/effort"));
  assert.deepEqual(suggestions(menu, completion("agy", "/effort "), levels).map(x => x.value),
    ["/effort low", "/effort high"]);
  assert.equal(completion("claude", "/effort "), null);
});

test("only complete ordinary turns can accept guidance, including routed slash text", async () => {
  const { canGuide, planCommand } = await vite.ssrLoadModule("/src/lib/slash.ts");
  const prompt = { body: { kind: "user", text: "Continue", active: true } };
  for (const cli of ["codex", "claude", "agy"]) {
    assert.equal(canGuide(cli), false);
    assert.equal(canGuide(cli, { ...prompt, source_bytes: 130000 }), false);
    assert.equal(canGuide(cli, { body: { ...prompt.body, active: false } }), false);
    assert.equal(canGuide(cli, { body: { ...prompt.body, text: "/plan draft" } }), false);
    assert.equal(canGuide(cli, prompt), true);
    assert.equal(planCommand(cli, "/cli:plan outline"), cli === "agy");
    assert.equal(planCommand(cli, "/planning"), false);
  }
  for (const text of ["/plan draft", "/cli:plan draft"]) {
    assert.equal(canGuide("agy", { body: { ...prompt.body, text } }), false);
    for (const route of [{ source: "peer" }, { wake_at: 1 }]) {
      assert.equal(canGuide("agy", { body: { ...prompt.body, text, route } }), true);
    }
  }
});

test("plan mode follows a draft without masking commands or duplicating the menu", async () => {
  const { planPrompt, planTask, slashMenu } = await vite.ssrLoadModule("/src/lib/slash.ts");
  const announced = [{ label: "/plan", description: "Plan" }, { label: "/check", description: "Check" }];
  for (const cli of ["codex", "claude", "agy"]) {
    assert.ok(!slashMenu(cli, announced, []).some(item => item.value === "/plan"));
    for (const text of ["topic", "  two\nlines", "/tmp", "/tmp/notes.md", "@{thread} [image]"]) {
      const draft = planPrompt(cli, text, announced);
      assert.equal(planTask(draft), text);
      assert.equal(planPrompt(cli, draft), draft);
    }
    for (const text of ["/new", "/goal pause", "/check x", "/cli:build", "/plan one"]) {
      assert.equal(planPrompt(cli, text, announced), text);
    }
  }
  assert.equal(planTask(" /plan\nfirst\nsecond"), "first\nsecond");
  assert.equal(planTask("/planner run"), undefined);
  assert.equal(planTask("text /plan task"), undefined);
  const skill = { name: "plan", enabled: true, kind: "skill", description: "Custom skill" };
  assert.ok(slashMenu("codex", announced, [skill]).some(item => item.value === "$plan"));
});
