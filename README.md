# T3 Voice

Talk to your [T3 Code](https://github.com/pingdotgg/t3code) agents from your iPhone.
Ask which tasks need you, send a follow-up to Claude or Codex, and hear when a task
finishes while your phone stays locked. The app and assistant speak French.

[What comes from the agent](#what-comes-from-the-agent) · [Get started](#get-started) · [iPhone guide](ios/README.md) · [Companion setup](companion/README.md) · [Voice history](ios/README.md#voice-history)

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

> « Quelles tâches attendent ma réponse ? »<br>
> « Demande à Codex d’ajouter un test pour le panier vide. »<br>
> « Préviens-moi quand cette tâche est terminée. »

The companion asks for spoken confirmation before sensitive actions.
While a session is open, it announces updates to tasks you follow.

The circle reacts to the louder of two audio tracks, your microphone and the
assistant. Its nine bars show recent audio levels over time. A louder syllable
makes a taller bar. The bars do not represent pitch or frequency bands.

## What comes from the agent

**You can use T3 Voice with both repository choices set to Aucun.** Pairing,
calls, task controls, voice previews and reply history work without a skills
repository, a Brain or an extra MCP server.

| Capability | Who provides it | Where you configure it |
| --- | --- | --- |
| List projects, start a task, send a message or follow progress | The companion’s built-in T3 tools | Pair the companion with T3 Code |
| Teach the voice assistant a workflow | A skill supplies instructions to the companion’s next Codex reasoning session | **Compétences** on the paired iPhone |
| Query another service, such as a monitoring dashboard | The agent running the task uses the tools its MCP servers expose, subject to its permissions | The target agent’s environment or project in T3 Code |
| Archive future assistant replies | The companion exports text to a private inbox. A separate importer can add references to the Brain | **Brain** on the paired iPhone |

For example, ask **« Demande à l’agent du projet de vérifier les erreurs depuis
le dernier déploiement. »** T3 Voice passes that request to an agent through T3.
A skill available to that agent can explain which checks to run. A monitoring
MCP server can supply the data if the agent has access. You can change the
agent’s monitoring tools without rebuilding the iPhone app.

The companion runs its own Codex process. An MCP server configured for a T3
agent does not automatically appear in that process. The iPhone currently
has no MCP management screen. Selecting a skills repository copies only
`SKILL.md` files
into the companion’s temporary workspace. It grants no service access and
leaves the target project’s `AGENTS.md` and `CLAUDE.md` in place.

Under **Réglages vocaux → Dépôts GitHub → Compétences et Brain**, choose
either repository, both or neither.
[The operator prepares the available repositories](companion/deploy/README.md).
Choosing a Brain enables archiving for new sessions. Searching existing notes
requires a separate tool or other read access on the agent.

## Get started

1. **Set up the [companion](companion/README.md)** alongside T3 Code with Node.js
   22.18 or later. Connect it to T3, configure a [voice engine](companion/README.md#voice-engines)
   and make the companion reachable from the iPhone over HTTPS.
2. **Install the app on iOS 18 or later.** [Build with Xcode](ios/README.md)
   or sign an [unsigned iPhone build](ios/ci/README.md) with
   [SideStore](ios/README.md#install-a-native-build-with-sidestore).
3. **Pair your phone.** Run `t3-voice pair` on the companion and scan the
   single-use QR code within five minutes. Keep the code private.

## Make it yours

Open **Réglages vocaux** from the gear on the home screen.

- **Name your assistant.** Saving a name updates the title. The assistant uses
  that name from the next conversation.
- **Try a voice.** Choose **Écouter la voix** and tap the speaker before or
  during playback. Previews use Codex quota and stay out of voice history.
  The preview and live call have separate speaker controls.
- **Choose how it responds.** Set reply length and personal instructions.
  The model and reasoning effort apply to the Codex thread that handles
  delegated requests. Voice selection controls how the assistant sounds.

## Where your data goes

The iPhone exchanges audio with the voice engine over WebRTC. The companion
handles pairing, session setup and T3 tools. T3 credentials and voice provider
keys stay on the server.

**Historique vocal** shows the text the engine supplied for assistant replies.
The companion keeps up to 100 sessions per pairing for 30 days. It does not
include recordings or your turns in that history. Replies can quote you.

With Brain archival enabled, full replies stay outside Git. Only references
go into `conversations/raw/`. Deleting a history entry leaves the archive intact.

## Contributing

See the [contribution guide](CONTRIBUTING.md), [original specification](https://github.com/thomaseude/t3code-voice/issues/15)
and [discussions](https://github.com/thomaseude/t3code-voice/discussions).
Translations of the app and assistant are welcome.

[MIT](LICENSE) · Unofficial community project, independent of T3 Tools, Inc. and the T3 Code team.
