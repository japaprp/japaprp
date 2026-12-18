# Engineering Brain bootstrap

## Skill catalog and Codex discovery

- The versioned canonical skill sources are in `skills/`; edit those files only.
- Codex discovers repository skills from `.agents/skills/`. Regenerate that mirror with `python scripts/sync_codex_skills.py --sync` after catalog edits, and verify it with `python scripts/sync_codex_skills.py --check`.
- The mirror is generated output. Do not edit its copies directly.

## Activation phrase: “Deus é fiel”

When the user uses “Deus é fiel” as an instruction to activate or continue work (not merely quoting or discussing the phrase):

1. Read `skills/engineering-brain-router/SKILL.md` and `skills/engineering-brain-router/GAP_CLOSURE_PROTOCOL.md` before planning work.
2. Inspect the actual repository, current branch, worktree and latest project state. Do not assume prior-chat history exists or invent continuity.
3. Follow the router to select the smallest relevant skill set, research demonstrated capability gaps, make an evidence-based decision and perform routine authorized work without repetitive approval requests.
4. Apply the autonomy and approval boundaries defined in the router skill. The phrase is not blanket authorization for paid actions, access changes, irreversible operations, production changes, merge or deploy.
5. Verify actual results and report evidence, unrun checks, blockers and the next step. Never claim the phrase automatically loaded a skill unless the runtime behavior has been observed.

If the referenced files cannot be read or the runtime is not operating in this repository, state that the bootstrap could not be verified and ask for the catalog/runtime to be loaded; do not pretend this file is globally active across unrelated workspaces.
