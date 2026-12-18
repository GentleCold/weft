import type { Preset, Session } from "../proto";

// Snapshot once when the dialog opens. A live update must not reorder choices
// or replace the selection under a pointer.
export function threadChoices(machine: string, presets: Preset[], sessions: Session[], current?: Session) {
  const active = presets.find((p) => p.machine_id === machine && p.id === current?.preset_id);
  const available = presets.filter((p) => p.machine_id === machine &&
    (active && p.cli === active.cli ? p.id === active.id : !p.env_id));
  const recent = new Map<string, Session>();
  const models = new Map<string, Session>();
  for (const s of sessions) {
    if (s.archived || s.needs_access) continue;
    const key = s.preset_id + "/" + (s.provider_id ?? "");
    if ((recent.get(s.preset_id)?.updated_at ?? -1) < s.updated_at) recent.set(s.preset_id, s);
    if ((models.get(key)?.updated_at ?? -1) < s.updated_at) models.set(key, s);
  }
  available.sort((a, b) => (recent.get(b.id)?.updated_at ?? 0) - (recent.get(a.id)?.updated_at ?? 0));
  return {
    order: available.map((p) => p.id),
    provider: (id: string) => recent.get(id)?.provider_id,
    model: (id: string, provider: string | undefined) =>
      current?.preset_id === id && current.provider_id === provider ? current.model :
        models.get(id + "/" + (provider ?? ""))?.model,
  };
}
