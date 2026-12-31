# Making a release

1. Set `version` in `package.json` (and the lock file) to the new number.
2. Write `docs/releases/<version>.md`: what to do before updating, what is new, every new setting with
   its default, downtime, memory and the way back to the release the live panel runs.
3. Rehearse the update in a throwaway VM, from the release the live panel runs:
   `system/rehearse-release.py`. Update, acceptance, way back, forward again.
4. Merge to `main`, wait for CI, then tag `v<version>` and publish the release with the notes.
5. Update the live panel: back up first, deploy the tagged commit, run `system/accept.py`, and have the
   owner check what only a signed-in person can.
6. Update the website.
