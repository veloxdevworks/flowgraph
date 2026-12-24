import { createInMemoryMemoryBackend } from "@flowgraph/core";
import { describeNodeNotesConformance } from "./node-notes-conformance.js";

describeNodeNotesConformance("in-memory", async () => ({ backend: createInMemoryMemoryBackend() }));
