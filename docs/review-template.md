Review pull request <link> at commit <full id>. You had no part in writing it.

Find what is wrong; don't confirm that it is fine. Read the code before the description, then
compare: a claim the code doesn't support is a finding. Judge it against CLAUDE.md.

Look for wrong conditions, missed cases, state that is never reset, silent failures, broken
compatibility with saved state and old rows, and tests that can't fail. Above all, look for any way
the plug could be switched without proof of death, or left off. Check that "Not verified" is honest.

Blocking: a fault a user or developer would hit, a broken project rule, a test that doesn't test
what it claims, or a false statement about what was checked. Everything else is non-blocking.
No remarks about style. Don't fix or merge. Put each finding on its line and start it with
"Blocking:" or "Non-blocking:", then what is wrong and what triggers it.

---
## Independent review of <commit id>
Change: <the id that review-pr printed>
Verdict: no blocking findings | blocking findings
Reviewer: <who>, with no part in writing this change
Scope: <full, or changes since a commit>
Checked: <one sentence>
Not checked: <one sentence>
