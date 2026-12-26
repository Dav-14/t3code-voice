import { packager } from "@electron/packager";

const platform = process.env.T3_VOICE_BUILD_PLATFORM ?? process.platform;
const arch = process.env.T3_VOICE_BUILD_ARCH ?? process.arch;
if (
  !["darwin", "win32"].includes(platform) ||
  !["arm64", "x64"].includes(arch)
) {
  throw new Error("Choose darwin or win32 and arm64 or x64.");
}

await packager({
  dir: ".",
  out: "out",
  name: "T3 Voice",
  executableName: "T3 Voice",
  appBundleId: "com.t3voice.desktop",
  platform,
  arch,
  asar: true,
  overwrite: true,
  extraResource: ["../LICENSE"],
  ignore: [
    /^\/(out|test)(\/|$)/,
    /^\/(?:biome\.json|package-app\.js|README\.md)$/,
  ],
  extendInfo: {
    NSMicrophoneUsageDescription:
      "T3 Voice utilise le microphone pendant les conversations vocales.",
  },
});
