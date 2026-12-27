# T3 Voice

Talk to your [T3 Code](https://github.com/pingdotgg/t3code) agents from your iPhone or from the [desktop app](desktop/README.md) on Windows and macOS.
Ask which tasks need you, send a follow-up to Claude or Codex, and hear when a task
finishes while your phone stays locked. The app and assistant speak French.

[Who does what](#who-does-what) · [Get started](#get-started) · [iPhone guide](ios/README.md) · [Companion setup](companion/README.md) · [Voice history](ios/README.md#voice-history)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/preview/iphone.png">
  <img src="docs/preview/iphone.gif" width="100%" alt="Three iPhone mockups showing QR pairing, Écho speaking above the task list, and a voice preview with its own speaker button.">
</picture>

**Interactive mockup** · Open [the HTML file](docs/preview/index.html), select **Download raw file** on GitHub, then open the download in a browser.
Use **Accueil**, **Réglages** and **Connexion** to explore the three screens.
The demo runs offline with sample data and simulated motion. It plays no audio.
[Still image](docs/preview/iphone.png) · [Original project demo](https://github.com/user-attachments/assets/d106c9c4-7c14-4b84-953e-bb87429b6266)

## Try a conversation

Tap the circle, authenticate and wait for the start sound. You can also start
from Siri, the Action Button or Control Center.

> « Donne-moi les MCP. »<br>
> « Quelles tâches attendent ma réponse ? »<br>
> « Demande à Codex d’ajouter un test pour le panier vide. »<br>
> « Préviens-moi quand cette tâche est terminée. »

The standalone engine asks for spoken confirmation before sensitive actions.
With the shared socket, T3 controls permissions. In full-access mode,
explicit requests skip the extra spoken confirmation. T3 and MCP policies
still apply. Voice never collects passwords.

After a companion restart, compatible iOS clients can reconnect to the same
T3 and Codex thread through the shared provider without replaying
commands. On iOS, Windows and macOS, eligible calls can use the device's
speech text to fill gaps in saved Voice history. This does not update Brain.
While a session is open, it announces updates to tasks you follow.

The circle reacts to the louder of two audio tracks, your microphone and the
assistant. Its nine bars show recent audio levels over time. A louder syllable
makes a taller bar. The bars do not represent pitch or frequency bands.

## Who does what

| Component | What it handles | Where to configure it |
| --- | --- | --- |
| [iPhone app](ios/README.md) | QR pairing, call controls, live audio levels, voice previews, task list and history | **Réglages vocaux** for the assistant’s name, voice, response style and delegation preferences |
| [Desktop app](desktop/README.md) | Voice calls, activity, settings, history and a floating companion on Windows and macOS | Uses the same voice companion as the iPhone app |
| [Voice sidecar](companion/README.md#sidecar-mode) | Pairing, WebRTC setup, task updates and per-device history | Voice server for login, retention and archive routing |
| [T3 Code](https://github.com/pingdotgg/t3code) | Projects, threads, provider defaults, worktrees and the enabled skill catalogue | T3 Code project and thread settings |
| Target agent | Executes tasks under its own instructions, skills, hooks, MCP connections and permissions | Agent environment and project instructions |
| [Optional archive worker](#where-your-data-goes) | Filters both speakers’ words and publishes one raw transcript per routed Codex call | Server-side hook, private destination and device consent |

### A spoken request

> « Prépare mon briefing du matin dans le projet Atlas. »

In standalone mode, Voice looks up the skills enabled for Atlas and the selected provider.
It can suggest a matching skill even if you never say its name. The agent
decides whether to use it and can read a calendar only if its tools and
permissions allow that. A follow-up uses the existing thread’s catalogue.

### Brain and skills

In standalone mode, ask for MCP servers to hear which ones T3 Code has enabled. Specify a project
or followed task to include its overrides. This checks configuration only.

Install shared skills in the agent environment. Configure Brain search there
too, for example through `agent-rag search` in the agent’s instructions.
Reading existing knowledge and archiving a call are independent. Enabling one
does not enable the other. The phone needs no GitHub credentials.

With the [shared socket](companion/README.md#shared-socket), T3 Code opens
a new Codex conversation for each call. By default T3 asks for approvals.
For research where prior personal context may help, Voice asks Codex to search
configured memory and relevant T3 conversations before external sources only
if personal research is enabled and authorized for the caller. The coordinated
work-turn instruction requires a compatible provider and shared Full Access
mode. Availability depends on the provider, its tools and permissions.
Instructions alone do not enforce access or guarantee search order; current
facts still need verification.
An administrator can enable full access for every paired caller on the server. The same Codex process
handles voice and tools in that conversation. It uses the voice project's
skills, hooks and MCP permissions. Other projects can have different tools.
A configured MCP may still require authentication. Previews and quota checks
use the sidecar’s separate login.

## Get started

1. **Set up the [companion](companion/README.md)** alongside T3 Code with Node.js
   22.18 or later. Connect it to T3, configure a [voice engine](companion/README.md#voice-engines)
   and make the companion reachable from the iPhone over HTTPS.
2. **Install the app on iOS 18 or later.** [Build with Xcode](ios/README.md)
   or sign an [unsigned iPhone build](ios/ci/README.md) with
   [SideStore](ios/README.md#install-a-native-build-with-sidestore).
3. **Pair your phone.** Run `t3-voice pair` on the companion and scan the
   single-use QR code within five minutes. Keep the code private.

On Windows or macOS, follow the [desktop guide](desktop/README.md) to build the app and pair it with the existing companion.

## Make it yours

Open **Réglages vocaux** from the gear on the home screen.

- **Name your assistant.** Saving a name updates the title. The assistant uses
  that name from the next conversation.
- **Try a voice.** Choose **Écouter la voix** and tap the speaker before or
  during playback. Previews use Codex quota and stay out of voice history.
  The preview sends synthetic silence with the microphone closed. Update the
  [companion](companion/README.md) before the app to enable this audio stream.
  The preview and live call have separate speaker controls.
- **Choose how it responds.** Set reply length and personal instructions.
  The model and reasoning effort apply to the Codex thread that handles
  delegated requests. Voice selection controls how the assistant sounds.

## Where your data goes

The iPhone exchanges audio with the voice engine over WebRTC. The companion
handles pairing, session setup and T3 tools. T3 credentials and voice provider
keys stay on the server.

**Conversation vocale** displays both speakers as the engine sends text.
**Historique vocal** includes both speakers for new sessions with two-speaker
archival enabled. Other sessions retain assistant replies only. The companion
keeps up to 100 sessions per pairing for 30 days, without audio recordings.

With the optional [sidecar review queue](companion/README.md#sidecar-mode),
an authorized server worker can publish both speakers' filtered words as one
private Brain note per Codex call in `conversations/raw/`. API fallback calls stay in phone history only.
After an interruption the companion recovers the latest saved two-speaker
history as **Incomplet**. A configured socket archive can also retain filtered
partial calls in Brain with `status: incomplete`. Only received text is recoverable.
Deleting phone history leaves archives intact.

## Contributing

See the [contribution guide](CONTRIBUTING.md), [original specification](https://github.com/thomaseude/t3code-voice/issues/15)
and [discussions](https://github.com/thomaseude/t3code-voice/discussions).
Translations of the app and assistant are welcome.

[MIT](LICENSE) · Unofficial community project, independent of T3 Tools, Inc. and the T3 Code team.

The [server release workflow](companion/README.md#server-image-releases) publishes stable `voice-vX.Y.Z` images independently of the client builds.
