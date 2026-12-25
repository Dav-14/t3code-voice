# Connect a skills repository and a private Brain

The operator authorizes local Git checkouts. A paired iPhone chooses from their
GitHub names under **Réglages vocaux → Dépôts GitHub**. Both choices start empty.
Only authorize repositories that every paired device may see and use.

## Prepare the server

Use Git, Node.js and GitHub CLI on the operator's host. Use a GitHub account
that can read the two repositories. Run `gh auth login --web` if needed.
Keep its credentials on that host. The companion process only needs access to
the selected files. It does not need the operator's home directory or GitHub login.

1. Choose a clean, reviewed skills checkout at a trusted revision. Mount
   `skills/` read-only. Each immediate subdirectory may supply a regular
   `SKILL.md`. A new Codex reasoning session copies those documents into
   a private temporary directory. The limit is 128 documents and 2 MiB in total.
   The companion skips links, scripts, other resources and repository instructions.
   Skills that need scripts or extra files may not work. Review changes before
   updating this checkout. Only grant the operator write access.
2. Choose a local private Brain checkout containing `global/INSTRUCTIONS.md`
   and `conversations/raw/`. Create a separate persistent inbox outside Git,
   owned by the companion user with permissions `0700`. Use a different inbox
   for each Brain. Run the Brain importer under the same file owner, or provide
   a private replica with equivalent ownership and permissions.
3. In the companion directory, set `SKILLS_CHECKOUT`, `BRAIN_CHECKOUT` and
   `VOICE_INBOX` to those paths. Run the commands with the same mount paths
   the service uses, or translate the paths in the resulting JSON for the service.

```sh
T3VOICE_SKILLS_REPOS=$(node deploy/repositories.mjs skills "$SKILLS_CHECKOUT") &&
T3VOICE_BRAIN_REPOS=$(node deploy/repositories.mjs brain "$BRAIN_CHECKOUT" "$VOICE_INBOX") &&
export T3VOICE_SKILLS_REPOS T3VOICE_BRAIN_REPOS
```

The helper checks the GitHub origin and verifies Brain privacy. It writes one JSON
map per invocation. A failure leaves stdout empty. Only use the output after
both commands succeed. Supply the maps to the service's environment. To offer
several choices, combine each role's entries into a single JSON object.

## Enable raw references

Generate the matching importer configuration on the importer host with
`node deploy/repositories.mjs routes "$BRAIN_CHECKOUT" "$VOICE_INBOX"`.
Install the resulting JSON as the importer's private `routes.json` with mode
`0600`. Use the importer's own paths for a separate host. Enable the importer’s
file watcher and recovery timer before enabling archival on the phone. The companion emits one JSON file per closed
conversation containing assistant text. The importer creates a reference in
`conversations/raw/`. Without that worker the files remain in the inbox.
The services do not push private material to GitHub. Review the project’s own
Git synchronization policy separately.

Confirm **Enregistrer et activer** and complete a test conversation with
synthetic text. Check the private file and the matching raw reference, then
replay the import and confirm the reference remains unique. Choose **Aucun**
to stop archiving future sessions. Removing phone history leaves archived
copies in place. Apply a separate retention policy to the inbox and references.
