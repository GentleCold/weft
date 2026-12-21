import type { Preset, Session, ThreadSelection } from "../proto";

// Snapshot once when the dialog opens. A live update must not reorder choices
// or replace the selection under a pointer.
export function threadChoices(machine: string, presets: Preset[], sessions: Session[], current?: Session,
  defaults?: ThreadSelection[]) {
  const active = presets.find((p) => p.machine_id === machine && p.id === current?.preset_id);
  const available = presets.filter((p) => p.machine_id === machine &&
    (active && p.cli === active.cli ? p.id === active.id : !p.env_id));
  const ids = new Set(available.map(p => p.id));
  const saved = new Map(defaults?.filter(s => ids.has(s.preset_id)).map(s => [s.preset_id, s]));
  const recent = new Map<string, Session>();
  const models = new Map<string, Session>();
  const time = (s?: Session) => s?.created_at ?? s?.updated_at ?? -1;
  // Only older Hubs lack an explicit history of choices. Agent-created threads must not seed it.
  if (!defaults) for (const s of sessions) {
    if (!ids.has(s.preset_id) || s.archived || s.needs_access) continue;
    const key = s.preset_id + "/" + (s.provider_id ?? "");
    if (time(recent.get(s.preset_id)) < time(s)) recent.set(s.preset_id, s);
    if (time(models.get(key)) < time(s)) models.set(key, s);
  }
  if (!defaults) available.sort((a, b) => time(recent.get(b.id)) - time(recent.get(a.id)));
  const choice = (id: string) => saved.get(id) ?? recent.get(id);
  return {
    order: [...new Set([...saved.keys(), ...available.map(p => p.id)])],
    provider: (id: string) => active?.id === id ? current?.provider_id : choice(id)?.provider_id,
    effort: (id: string) => saved.get(id)?.effort,
    model: (id: string, provider: string | undefined) => {
      if (current && active?.id === id && current.provider_id === provider) return current.model;
      const selected = choice(id);
      if (selected?.provider_id === provider) return selected?.model;
      return models.get(id + "/" + (provider ?? ""))?.model;
    },
  };
}
