import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const CONFIG_DIR = join(homedir(), ".t3-voice-sidecar");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

const defaultT3Home = process.env.T3CODE_HOME ?? join(homedir(), ".t3");

function defaultT3LaunchCommand(): string[] {
  const programs = join(process.env.LOCALAPPDATA ?? "", "Programs", "t3code");
  for (const exe of ["T3 Code.exe", "T3 Code (Nightly).exe"]) {
    if (process.platform === "win32" && existsSync(join(programs, exe))) return [join(programs, exe)];
  }
  return [join(defaultT3Home, "bin", process.platform === "win32" ? "t3.cmd" : "t3")];
}

const ConfigFile = z.object({
  anthropicApiKey: z.string().min(1).nullish(),
  voice: z.string().min(1).default("af_heart"),
  pushToTalkHotkey: z.string().min(1).default("Ctrl+Shift+Space"),
  listenMode: z.enum(["ptt", "vad"]).default("ptt"),
  claudeVia: z.enum(["subscription", "api"]).default("subscription"),
  t3Home: z.string().min(1).default(defaultT3Home),
  t3LaunchCommand: z.array(z.string().min(1)).min(1).optional(),
});

export type Config = Omit<z.infer<typeof ConfigFile>, "t3LaunchCommand"> & {
  anthropicApiKey: string | null;
  t3LaunchCommand: string[];
  t3Cli: string;
};

/** Reads the config file, writing a default one on first run. The API key falls back to ANTHROPIC_API_KEY. */
export async function loadConfig(): Promise<Config> {
  if (!existsSync(CONFIG_PATH)) {
    await mkdir(CONFIG_DIR, { recursive: true });
    const starter = {
      anthropicApiKey: null,
      voice: "af_heart",
      pushToTalkHotkey: "Ctrl+Shift+Space",
      listenMode: "ptt",
      claudeVia: "subscription",
      t3LaunchCommand: defaultT3LaunchCommand(),
    };
    await writeFile(CONFIG_PATH, JSON.stringify(starter, null, 2) + "\n");
  }
  const parsed = ConfigFile.safeParse(JSON.parse(await readFile(CONFIG_PATH, "utf8")));
  if (!parsed.success) throw new Error(`Invalid ${CONFIG_PATH}: ${z.prettifyError(parsed.error)}`);
  const file = parsed.data;
  return {
    ...file,
    anthropicApiKey: file.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY ?? null,
    t3LaunchCommand: file.t3LaunchCommand ?? defaultT3LaunchCommand(),
    t3Cli: join(file.t3Home, "bin", process.platform === "win32" ? "t3.cmd" : "t3"),
  };
}

/** Writes one setting back to the config file, keeping every other field as the user wrote it. */
export async function saveConfigField(key: string, value: unknown): Promise<void> {
  const raw = JSON.parse(await readFile(CONFIG_PATH, "utf8")) as Record<string, unknown>;
  raw[key] = value;
  await writeFile(CONFIG_PATH, JSON.stringify(raw, null, 2) + "\n");
}
