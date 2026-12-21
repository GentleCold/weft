import { createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Cli } from "../proto";
import { profiles, providerModels } from "../state/profiles";
import { t } from "../strings";
import { type Choice, Select } from "./pick";

export function ModelPicker(props: {
  cli: Cli; preset: string; project: string;
  value: string; machine: string; provider?: string; disabled: boolean; defaultModel?: string | null;
  onChange: (model: string) => void;
}): JSX.Element {
  const [catalog, setCatalog] = createSignal<{ id: string; models: string[] }>();
  const source = () => props.provider ?? props.preset + "/" + props.project;
  let loading: string | undefined;
  let revision = 0;
  onCleanup(() => revision++);
  const refreshModels = async () => {
    const id = source();
    if (!id || loading === id || props.cli === "agy" && !props.provider) return;
    loading = id;
    const token = ++revision;
    try {
      const models = props.provider ? await providerModels(props.machine, props.provider) :
        (await profiles(props.machine, { action: "native_models", preset_id: props.preset,
          project_id: props.project }, "provider_models")).models;
      if (revision === token && source() === id) setCatalog({ id, models });
    } catch {
      // Custom model ids remain usable when the provider has no list.
    } finally {
      if (revision === token) loading = undefined;
    }
  };
  const modelChoices = (): Choice[] => {
    const list = catalog();
    const models = new Set(list && list.id === source() ? list.models : []);
    if (props.defaultModel) models.add(props.defaultModel);
    if (props.value) models.add(props.value);
    return [{ value: "", label: t.chat.cliModel }, ...Array.from(models, (value) => ({ value, label: value }))];
  };
  return <Select value={props.value} options={modelChoices()} disabled={props.disabled} label={t.chat.model}
    find={t.chat.findModel} custom={(value) => ({ value, label: value, note: t.chat.useModel })}
    onOpen={refreshModels} onChange={props.onChange} />;
}
