import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemberMainModel } from "./model-roles.js";

vi.hoisted(() => {
  process.env.PI_DEFAULT_PROVIDER = "local";
  process.env.PI_DEFAULT_MODEL = "current-model";
  process.env.ARGO_LOCAL_MODELS = "current-model,picked-model";
  process.env.ARGO_LOCAL_MODELS_URL = "http://127.0.0.1:9/v1";
});

vi.mock("./model-roles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-roles.js")>()),
  resolveMemberMainModel: async () => mainModel,
}));
vi.mock("./model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-selection.js")>()),
  findConnectedModelCredential: async () => null,
}));

const { resolveRunModel } = await import("./run-model.js");
const { selectConfiguredModel } = await import("./model-roles.js");

let mainModel: MemberMainModel | null;
let botModel: { modelProvider: string | null; modelId: string | null; thinkingLevel: null };

function deps() {
  return {
    deploymentModelConfigured: true,
    billingEnabled: false,
    prisma: {
      bot: { findFirst: async () => botModel },
      deploymentSettings: { findUnique: async () => null },
    },
  } as never;
}

const scope = { userId: "user", spaceId: "space", botId: "bot" };

describe("bot model overrides", () => {
  beforeEach(() => {
    mainModel = null;
    botModel = { modelProvider: null, modelId: null, thinkingLevel: null };
  });

  it("follows the deployment default when the bot has no model of its own", async () => {
    await expect(resolveRunModel(deps(), scope)).resolves.toMatchObject({
      provider: "local",
      id: "current-model",
    });
  });

  it("falls back to the default when the deployment stopped offering the bot's model", async () => {
    botModel = { modelProvider: "local", modelId: "retired-model", thinkingLevel: null };
    await expect(resolveRunModel(deps(), scope)).resolves.toMatchObject({
      provider: "local",
      id: "current-model",
    });
  });

  it("keeps a saved model the deployment still offers", async () => {
    botModel = { modelProvider: "local", modelId: "picked-model", thinkingLevel: null };
    await expect(resolveRunModel(deps(), scope)).resolves.toMatchObject({ id: "picked-model" });
  });

  it("falls back to the default when the deployment stopped offering the member's main model", async () => {
    mainModel = { provider: "local", modelId: "retired-model", credential: null };
    await expect(resolveRunModel(deps(), scope)).resolves.toMatchObject({
      provider: "local",
      id: "current-model",
    });
  });

  it("keeps a main model the deployment still offers", async () => {
    mainModel = { provider: "local", modelId: "picked-model", credential: null };
    await expect(resolveRunModel(deps(), scope)).resolves.toMatchObject({ id: "picked-model" });
  });
});

describe("models on the operator's own server without billing", () => {
  const deployment = { provider: "local", model: "current-model" };
  const select = (input: Partial<Parameters<typeof selectConfiguredModel>[0]>) =>
    selectConfiguredModel({
      override: null,
      overrideCredential: null,
      main: null,
      defaults: { deployment },
      ...input,
    });
  const picked = { modelProvider: "local", modelId: "picked-model", thinkingLevel: null };
  const main = { provider: "local", modelId: "picked-model", credential: null };

  it("runs the bot's picked model", () => {
    expect(select({ override: picked })).toMatchObject({ id: "picked-model", source: "override" });
  });

  it("runs the member's main model", () => {
    expect(select({ main })).toMatchObject({ id: "picked-model", source: "main" });
  });

  it("follows the default for a model the server stopped offering", () => {
    expect(select({ override: { ...picked, modelId: "retired-model" } })).toMatchObject({
      id: "current-model",
      source: "deployment",
    });
    expect(select({ main: { ...main, modelId: "retired-model" } })).toMatchObject({
      id: "current-model",
      source: "deployment",
    });
  });

  it("does not run a local model when the deployment does not serve one", () => {
    expect(
      select({
        override: picked,
        defaults: { deployment: { provider: "openrouter", model: "vendor/model" } },
      }),
    ).toMatchObject({ provider: "openrouter", id: "vendor/model" });
  });
});
