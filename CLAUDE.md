# pi-overnight

- Never run `git push`. All changes land on GitHub via `gh api` (with `GH_TOKEN` unset: `env -u GH_TOKEN gh api ...`) as a single commit per change (git data API: blobs -> tree -> commit -> update ref). Run `git pull` afterwards to sync the local clone.
