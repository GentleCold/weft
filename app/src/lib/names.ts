import type { Project } from "../proto";
import { t } from "../strings";

export const projectName = (p: Project) => p.general && p.name === "General" ? t.project.general : p.name;
