# Bundled drop-in skills

Each folder here containing a `SKILL.md` is discovered by Argo at runtime
and offered to bots through the skills catalog and `skill_read`. The same
applies to any folder dropped into `$ARGO_SKILLS_DIR` (default
`/data/skills` on the app host), which wins over a bundled skill with the
same name. Reference `.md` files beside `SKILL.md` are readable through
`skill_read` with the file name.

The security set is the yaklang/hack-skills topic skills (MIT, see
`LICENSE-hack-skills`) plus `defensive-security-checks` and
`redteam-tools-index`, for authorized security research, bug bounty, CTF
and defensive work.
