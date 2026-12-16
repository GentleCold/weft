import type { Project, Preset } from "../proto";
import { t } from "../strings";

export const projectName = (p: Project) => p.general && p.name === "General" ? t.project.general : p.name;
export const presetName = (p: Preset) => p.automatic ? t.cli[p.cli] : p.name;
