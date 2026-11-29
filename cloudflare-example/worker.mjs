import { DurableObject } from "cloudflare:workers";
import app, { NicoApiCoordinator as Coordinator } from "./app.mjs";

export class NicoApiCoordinator extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.coordinator = new Coordinator(state, env);
  }

  fetch(request) {
    return this.coordinator.fetch(request);
  }
}

export default app;
