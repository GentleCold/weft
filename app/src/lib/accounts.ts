import type { Cli, Preset, ProviderInfo } from "../proto";

// Old named presets remain valid foreign keys. Prefer the thread's own ID,
// then the last-used binding. Environment IDs identify distinct accounts.
export function accountChoices(
  machine: string, clis: Cli[], presets: Preset[], providers: ProviderInfo[], current?: string,
) {
  const seen = new Set<string>();
  const result: Preset[] = [];
  const add = (p: Preset) => {
    const key = JSON.stringify([p.cli, p.native_auth, p.provider_id, p.env_id]);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(p);
  };
  const own = presets.find((p) => p.id === current);
  if (own) add(own);
  for (const preset of presets) add(preset);
  const sources = new Set(providers.map((p) => p.id));
  for (const p of presets) if (p.provider_id) sources.add(p.provider_id);
  for (const cli of clis) {
    // A virtual choice becomes a binding only when the user submits.
    for (const provider of [undefined, ...sources]) {
      add({ id: "+" + cli + "/" + (provider ?? ""), cli, machine_id: machine,
        automatic: !provider, native_auth: !provider, provider_id: provider,
        name: "", model: null, created_at: 0 });
    }
  }
  return result;
}
