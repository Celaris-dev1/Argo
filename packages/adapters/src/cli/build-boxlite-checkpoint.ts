import { BoxliteSandboxProvider } from "../boxlite-sandbox.js";

const apiKey = process.env.BOXLITE_API_KEY?.trim();
if (!apiKey) {
  process.stderr.write("Set BOXLITE_API_KEY to the BoxLite key this deployment uses.\n");
  process.exit(1);
}

const { name, built } = await new BoxliteSandboxProvider({ apiKey }).buildComputerCheckpoint();
process.stdout.write(
  built ? `Built BoxLite checkpoint ${name}.\n` : `BoxLite checkpoint ${name} is already ready.\n`,
);
