import { setPreflightEnvironment } from "@flowgraph/skills";
import { currentEnvironment } from "./environment.js";

// Skill preflight's default env is this invocation's environment, so a run's
// keys apply and a key that is not in the run is absent. Installed on import.
setPreflightEnvironment(currentEnvironment);
