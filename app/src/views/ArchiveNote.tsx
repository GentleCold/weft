import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { createLoad } from "../lib/load";
import { projectName } from "../lib/names";
import { joinPath } from "../lib/paths";
import type { Note, Project } from "../proto";
import { query } from "../state/sessions";
import { confirm, view } from "../state/ui";
import { t } from "../strings";
import { Markdown } from "./Markdown";
import { Select } from "./pick";
import { Button, BusyDots, Icon } from "./ui";

const a = t.article;
const message = (key: string) => a.errors[key] ?? a.error;
const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 96).replace(/^-|-$/g, "");

export function ArchiveNote(props: { id: string; note: Note; projects: Project[]; back: () => void }) {
  const { note, id } = untrack(() => ({ note: props.note, id: props.id }));
  const first = note.text.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim() ?? "";
  const [title, setTitle] = createSignal(first.slice(0, 140));
  const [summary, setSummary] = createSignal("");
  const [slug, setSlug] = createSignal(slugOf(first));
  const [project, setProject] = createSignal("");
  const [category, setCategory] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, report] = createSignal("");
  const [saved, setSaved] = createSignal("");
  const options = createMemo(() => props.projects.filter((p) => !p.general)
    .map((p) => ({ value: p.cwd, label: projectName(p), note: p.cwd })));
  const preview = createLoad(async (_, signal) => {
    const target = project();
    const result = await query(id, { kind: "article", project: target, version: note.version }, "article_preview", signal);
    return { ...result, target };
  }, { clearOnError: true });
  createEffect(project, (value) => { if (value) preview.reload(); });
  const plan = () => preview.data()?.target === project() && !preview.busy() ? preview.data() : undefined;
  const valid = () => plan() && title().trim() && slug() && slug() === slugOf(slug()) &&
    plan()?.categories.some((c) => c.id === category()) && options().some((p) => p.value === project());
  const destination = () => joinPath(plan()?.folder ?? "", slug() || a.slug);
  async function archive() {
    const reviewed = plan();
    if (!reviewed || !valid() || busy()) return;
    const publish = { title: title().trim(), summary: summary().trim(), category: category(), slug: slug(), digest: reviewed.digest };
    setBusy(true);
    report("");
    try {
      if (!await confirm(a.confirm(note.version, destination(), reviewed.images.length), a.save)) return;
      const result = await query(id, { kind: "article", version: note.version, project: reviewed.target, publish }, "article_saved");
      setSaved(result.path);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "";
      report(message(reason));
      if (reason === "article_changed") preview.reload();
    } finally {
      setBusy(false);
    }
  }

  return <>
    <header class="thread-tools note-tools">
      <button disabled={busy()} onClick={props.back}><Icon name="back" />{t.thread.note}</button>
      <div class="thread-spacer" /><strong>{a.title} · v{note.version}</strong>
    </header>
    <div class="thread-scroll archive-note">
      <Show when={!saved()} fallback={<>
        <h3>{a.done}</h3>
        <code>{saved()}</code>
        <Button onClick={() => view({ kind: "file", sessionId: id, path: joinPath(saved(), "src/01.md") })}>{a.open}</Button>
      </>}>
        <p class="muted">{a.hint}</p>
        <div class="archive-field">{a.project}
          <Select value={project()} label={a.project} placeholder={a.choose} disabled={busy()} options={options()}
            find={options().length > 6 ? a.choose : undefined}
            onChange={(value) => { setCategory(""); report(""); setProject(value); }} />
        </div>
        <Show when={preview.busy()}><BusyDots /></Show>
        <Show when={!preview.busy() && preview.problem()}>{(problem) =>
          <p class="problem">{message(problem())} <button class="link" onClick={preview.reload}>{t.attach.retry}</button></p>}
        </Show>
        <Show when={plan()}>{(info) => <>
          <label class="archive-field">{a.name}
            <input value={title()} maxlength={140} disabled={busy()} onInput={(e) => setTitle(e.currentTarget.value)} />
          </label>
          <div class="archive-field">{a.category}
            <Select value={category()} label={a.category} placeholder={a.chooseCategory} disabled={busy()}
              options={info().categories.map((c) => ({ label: c.name, value: c.id }))} onChange={setCategory} />
          </div>
          <label class="archive-field">{a.summary}
            <textarea rows={2} maxlength={480} disabled={busy()} value={summary()} onInput={(e) => setSummary(e.currentTarget.value)} />
          </label>
          <label class="archive-field">{a.slug}
            <input class="mono" value={slug()} placeholder={a.sample} maxlength={96} disabled={busy()}
              onInput={(e) => setSlug(e.currentTarget.value)} />
          </label>
          <code>{destination()}</code>
          <Show when={slug() && slug() !== slugOf(slug())}><p class="problem">{a.errors.article_fields}</p></Show>
          <details><summary>{a.images(info().images.length)}</summary>
            <For each={info().images}>{(file) => <code>{file}</code>}</For>
          </details>
          <details><summary>{t.thread.preview} · v{note.version}</summary>
            <Markdown text={note.text} sessionId={id} final />
          </details>
        </>}</Show>
        <Show when={error()}><p role="alert" class="problem">{error()}</p></Show>
      </Show>
    </div>
    <Show when={!saved()}>
      <footer class="thread-tools note-actions">
        <span>{a.private}</span><div class="thread-spacer" />
        <Button kind="primary" disabled={busy() || !valid()} onClick={archive}>{busy() ? <BusyDots /> : a.save}</Button>
      </footer>
    </Show>
  </>;
}
